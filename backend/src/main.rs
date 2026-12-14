mod account;
mod api;
mod chat;
mod common;
mod media;
mod memory_comments;
mod notifications;
mod plans;
mod privacy;
mod push;
mod push_proxy;
mod realtime;
mod security;
#[cfg(test)]
mod tests;
mod together;

use std::{error::Error, io::IsTerminal, net::SocketAddr, path::PathBuf};

use clap::{Parser, Subcommand};
use sqlx::{PgPool, postgres::PgPoolOptions};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    Serve,
    Migrate,
    SetupLink,
    GenerateVapid,
    PushProxy,
    CheckPushEgress,
    Bootstrap {
        #[arg(long)]
        login: String,
        #[arg(long)]
        name: String,
        #[arg(long, help = "Read a password from a redirected stdin stream")]
        password_stdin: bool,
    },
    ResetPassword {
        #[arg(long)]
        login: String,
    },
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| "only_us=info".into()),
        )
        .init();

    if let Err(error) = run(Cli::parse()).await {
        eprintln!("Only Us: {error}");
        std::process::exit(1);
    }
}

async fn connect() -> Result<PgPool, Box<dyn Error>> {
    let database_url = std::env::var("DATABASE_URL").map_err(|_| "Укажите DATABASE_URL в .env")?;
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .connect(&database_url)
        .await
        .map_err(
            |_| "Не удалось подключиться к PostgreSQL. Проверьте DATABASE_URL и доступность БД",
        )?;
    sqlx::migrate!().run(&pool).await?;
    Ok(pool)
}

async fn run(cli: Cli) -> Result<(), Box<dyn Error>> {
    if matches!(cli.command, Some(Command::GenerateVapid)) {
        push::generate_keys();
        return Ok(());
    }
    if matches!(cli.command, Some(Command::PushProxy)) {
        return push_proxy::run().await;
    }
    if matches!(cli.command, Some(Command::CheckPushEgress)) {
        return push::check_egress().await;
    }
    dotenvy::dotenv().ok();
    let db = connect().await?;

    match cli.command.unwrap_or(Command::Serve) {
        Command::GenerateVapid | Command::PushProxy | Command::CheckPushEgress => unreachable!(),
        Command::Migrate => println!("Миграции применены."),
        Command::SetupLink => {
            let origin = std::env::var("APP_ORIGIN").map_err(|_| "Укажите APP_ORIGIN в .env")?;
            let url = url::Url::parse(&origin)?;
            if !matches!(url.scheme(), "http" | "https")
                || origin != url.origin().ascii_serialization()
            {
                return Err("Укажите точный адрес приложения в APP_ORIGIN".into());
            }
            let mut link = url.join("/register")?;
            let token = account::issue_setup_token(&db).await?;
            link.set_fragment(Some(&format!("token={token}")));
            println!("{link}");
        }
        Command::Bootstrap {
            login,
            name,
            password_stdin,
        } => {
            let password = if password_stdin {
                if std::io::stdin().is_terminal() {
                    return Err("--password-stdin требует перенаправленный ввод".into());
                }
                let mut password = String::new();
                std::io::stdin().read_line(&mut password)?;
                password.trim_end_matches(['\r', '\n']).to_owned()
            } else {
                read_password()?
            };
            account::bootstrap(&db, &login, &name, password).await?;
            println!("Первый аккаунт создан.");
        }
        Command::ResetPassword { login } => {
            let password = read_password()?;
            account::reset_password(&db, &login, password).await?;
            println!("Пароль обновлён. Прежние сессии отозваны.");
        }
        Command::Serve => {
            let addr: SocketAddr = std::env::var("BIND_ADDR")
                .unwrap_or_else(|_| "127.0.0.1:3000".into())
                .parse()?;
            let state = api::AppState::from_env(db, addr)?;
            tokio::spawn(media::cleanup_loop(state.db.clone(), state.media.clone()));
            tokio::spawn(push::run(state.clone()));
            let mut router = api::router(state);
            if let Some(directory) = std::env::var_os("STATIC_DIR") {
                router = api::serve_frontend(router, &PathBuf::from(directory))?;
            }
            let listener = tokio::net::TcpListener::bind(addr).await?;
            tracing::info!(%addr, "Only Us");
            axum::serve(listener, router)
                .with_graceful_shutdown(shutdown())
                .await?;
        }
    }
    Ok(())
}

fn read_password() -> Result<String, Box<dyn Error>> {
    let password = rpassword::prompt_password("Пароль (от 12 символов): ")?;
    let confirmation = rpassword::prompt_password("Повторите пароль: ")?;
    if password != confirmation {
        return Err("Пароли не совпали".into());
    }
    Ok(password)
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
