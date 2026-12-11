use std::{
    error::Error,
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::Arc,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream, lookup_host},
    sync::Semaphore,
    time::timeout,
};
use url::{Host, Url};

use crate::{push::allowed_provider, security::csrf_matches};

const USER: &str = "only-us";
const HEADER_LIMIT: usize = 4096;
const MAX_CONNECTIONS: usize = 12;

fn secret() -> Result<String, Box<dyn Error>> {
    let value = std::env::var("PUSH_PROXY_SECRET")?;
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("PUSH_PROXY_SECRET must contain 64 hexadecimal characters".into());
    }
    Ok(value)
}

pub fn client_proxy() -> Result<Option<reqwest::Proxy>, Box<dyn Error>> {
    let value = std::env::var("PUSH_HTTPS_PROXY").unwrap_or_default();
    if value.is_empty() {
        return Ok(None);
    }
    let url = Url::parse(&value).map_err(|_| "Invalid PUSH_HTTPS_PROXY")?;
    if url.scheme() != "http"
        || !matches!(url.host(), Some(Host::Ipv4(address)) if address.is_private() || address.is_loopback())
        || url.port().is_none_or(|port| port == 0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "PUSH_HTTPS_PROXY must be a private IPv4 HTTP origin with an explicit port".into(),
        );
    }
    Ok(Some(
        reqwest::Proxy::https(url)?.basic_auth(USER, &secret()?),
    ))
}

pub async fn run() -> Result<(), Box<dyn Error>> {
    let bind: SocketAddrV4 = std::env::var("PUSH_PROXY_BIND")?.parse()?;
    if !bind.ip().is_private() || bind.port() == 0 {
        return Err("PUSH_PROXY_BIND must be a private IPv4 address with an explicit port".into());
    }

    let authorization = Arc::<str>::from(format!(
        "Basic {}",
        STANDARD.encode(format!("{USER}:{}", secret()?))
    ));
    let listener = TcpListener::bind(bind).await?;
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    tracing::info!(%bind, "Only Us Web Push egress listening");
    loop {
        let (client, source) = listener.accept().await?;
        if !matches!(source, SocketAddr::V4(address) if address.ip().is_private()) {
            continue;
        }
        let Ok(permit) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let authorization = authorization.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = timeout(Duration::from_secs(120), tunnel(client, &authorization)).await;
        });
    }
}

#[derive(Debug)]
enum Rejection {
    Invalid,
    Authentication,
    Provider,
}

fn connect_host<'a>(request: &'a str, expected: &str) -> Result<&'a str, Rejection> {
    let mut lines = request.split("\r\n");
    let mut line = lines
        .next()
        .ok_or(Rejection::Invalid)?
        .split_ascii_whitespace();
    let (Some("CONNECT"), Some(authority), Some("HTTP/1.1" | "HTTP/1.0"), None) =
        (line.next(), line.next(), line.next(), line.next())
    else {
        return Err(Rejection::Invalid);
    };
    let supplied = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("proxy-authorization")
            .then(|| value.trim())
    });
    if !supplied.is_some_and(|value| csrf_matches(expected, value)) {
        return Err(Rejection::Authentication);
    }
    authority
        .strip_suffix(":443")
        .filter(|host| allowed_provider(host))
        .ok_or(Rejection::Provider)
}

async fn request_header(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut buffer = [0; HEADER_LIMIT];
    let mut used = 0;
    while used < buffer.len() {
        let length = stream.read(&mut buffer[used..]).await?;
        if length == 0 {
            break;
        }
        used += length;
        if buffer[..used].ends_with(b"\r\n\r\n") {
            return String::from_utf8(buffer[..used].to_vec())
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error));
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        "Incomplete CONNECT request",
    ))
}

fn public_ipv4(address: Ipv4Addr) -> bool {
    let [first, second, third, _] = address.octets();
    !address.is_private()
        && !address.is_loopback()
        && !address.is_link_local()
        && !address.is_documentation()
        && !matches!(
            (first, second, third),
            (0 | 224..=255, _, _) | (100, 64..=127, _) | (192, 0, 0) | (198, 18..=19, _)
        )
}

async fn connect_provider(host: &str) -> std::io::Result<TcpStream> {
    let mut last_error =
        std::io::Error::new(std::io::ErrorKind::NotFound, "No public IPv4 address");
    for address in lookup_host((host, 443)).await? {
        if !matches!(address, SocketAddr::V4(address) if public_ipv4(*address.ip())) {
            continue;
        }
        match TcpStream::connect(address).await {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

async fn tunnel(mut client: TcpStream, expected: &str) -> std::io::Result<()> {
    let header = match timeout(Duration::from_secs(3), request_header(&mut client)).await {
        Ok(Ok(header)) => header,
        _ => return Ok(()),
    };
    let host = match connect_host(&header, expected) {
        Ok(host) => host,
        Err(rejection) => {
            let response = match rejection {
                Rejection::Invalid => "400 Bad Request",
                Rejection::Authentication => "407 Proxy Authentication Required",
                Rejection::Provider => "403 Forbidden",
            };
            client
                .write_all(
                    format!(
                        "HTTP/1.1 {response}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await?;
            return Ok(());
        }
    };
    let mut provider = match timeout(Duration::from_secs(5), connect_provider(host)).await {
        Ok(Ok(provider)) => provider,
        _ => {
            tracing::warn!(%host, "Web Push egress cannot reach provider");
            client
                .write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await?;
            return Ok(());
        }
    };
    client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;
    copy_bidirectional(&mut client, &mut provider).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_connect_to_authenticated_push_providers_on_https() {
        let request = |target: &str, credential: &str| {
            format!("CONNECT {target} HTTP/1.1\r\nProxy-Authorization: {credential}\r\n\r\n")
        };
        let good = request("web.push.apple.com:443", "Basic valid");
        assert_eq!(
            connect_host(&good, "Basic valid").unwrap(),
            "web.push.apple.com"
        );
        assert!(matches!(
            connect_host(&good, "Basic wrong"),
            Err(Rejection::Authentication)
        ));
        for target in [
            "web.push.apple.com:80",
            "web.push.apple.com.example.org:443",
            "127.0.0.1:443",
        ] {
            assert!(matches!(
                connect_host(&request(target, "Basic valid"), "Basic valid"),
                Err(Rejection::Provider)
            ));
        }
        for address in [
            "0.0.0.0",
            "127.0.0.1",
            "172.17.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "192.0.2.1",
            "224.0.0.1",
        ] {
            assert!(!public_ipv4(address.parse().unwrap()));
        }
    }
}
