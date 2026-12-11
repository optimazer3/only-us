use std::error::Error;

#[cfg(unix)]
mod linux {
    use std::{
        error::Error,
        net::{Ipv4Addr, SocketAddrV4},
        os::unix::fs::{FileTypeExt, PermissionsExt},
        path::{Path, PathBuf},
        sync::Arc,
        time::Duration,
    };

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional},
        net::{TcpListener, TcpStream, UnixListener, UnixStream, lookup_host},
        sync::Semaphore,
        time::timeout,
    };

    use crate::push::allowed_provider;

    const HEADER_LIMIT: usize = 4096;
    const MAX_CONNECTIONS: usize = 12;
    const CONNECTION_TIMEOUT: Duration = Duration::from_secs(120);

    fn socket_path() -> Option<PathBuf> {
        std::env::var_os("PUSH_EGRESS_SOCKET")
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
    }

    pub fn client_proxy() -> Result<Option<reqwest::Proxy>, Box<dyn Error>> {
        let Some(path) = socket_path() else {
            return Ok(None);
        };
        let local = std::net::TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))?;
        local.set_nonblocking(true)?;
        let address = local.local_addr()?;
        let listener = TcpListener::from_std(local)?;
        // Reqwest speaks HTTPS CONNECT over TCP. Keep its entry point inside this container.
        tokio::spawn(bridge_local_socket(listener, path));
        Ok(Some(reqwest::Proxy::https(format!("http://{address}"))?))
    }

    async fn bridge_local_socket(listener: TcpListener, path: PathBuf) {
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        while let Ok((mut client, _)) = listener.accept().await {
            let Ok(permit) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let path = path.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = timeout(CONNECTION_TIMEOUT, async {
                    let mut egress = UnixStream::connect(path).await?;
                    copy_bidirectional(&mut client, &mut egress).await
                })
                .await;
            });
        }
    }

    pub async fn run() -> Result<(), Box<dyn Error>> {
        let path = socket_path().ok_or("Missing PUSH_EGRESS_SOCKET")?;
        remove_stale_socket(&path).await?;
        let listener = UnixListener::bind(&path)?;
        tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await?;
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        tracing::info!("Only Us Web Push egress listening on its private socket");
        loop {
            let (client, _) = listener.accept().await?;
            let Ok(permit) = slots.clone().try_acquire_owned() else {
                continue;
            };
            tokio::spawn(async move {
                let _permit = permit;
                let _ = timeout(CONNECTION_TIMEOUT, tunnel(client)).await;
            });
        }
    }

    async fn remove_stale_socket(path: &Path) -> std::io::Result<()> {
        match tokio::fs::symlink_metadata(path).await {
            Ok(metadata) if metadata.file_type().is_socket() => {
                match UnixStream::connect(path).await {
                    Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
                        tokio::fs::remove_file(path).await
                    }
                    Err(error) => Err(error),
                    Ok(_) => Err(std::io::Error::new(
                        std::io::ErrorKind::AddrInUse,
                        "Push socket is active",
                    )),
                }
            }
            Ok(_) => Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "Push socket path contains another file",
            )),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    #[derive(Debug)]
    enum Rejection {
        Invalid,
        Provider,
    }

    fn connect_host(request: &str) -> Result<&str, Rejection> {
        let mut line = request
            .lines()
            .next()
            .ok_or(Rejection::Invalid)?
            .split_ascii_whitespace();
        let (Some("CONNECT"), Some(authority), Some("HTTP/1.1" | "HTTP/1.0"), None) =
            (line.next(), line.next(), line.next(), line.next())
        else {
            return Err(Rejection::Invalid);
        };
        authority
            .strip_suffix(":443")
            .filter(|host| allowed_provider(host))
            .ok_or(Rejection::Provider)
    }

    async fn request_header(stream: &mut UnixStream) -> std::io::Result<String> {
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
            let std::net::SocketAddr::V4(address) = address else {
                continue;
            };
            if !public_ipv4(*address.ip()) {
                continue;
            }
            match TcpStream::connect(address).await {
                Ok(stream) => return Ok(stream),
                Err(error) => last_error = error,
            }
        }
        Err(last_error)
    }

    async fn tunnel(mut client: UnixStream) -> std::io::Result<()> {
        let header = match timeout(Duration::from_secs(3), request_header(&mut client)).await {
            Ok(Ok(header)) => header,
            _ => return Ok(()),
        };
        let host = match connect_host(&header) {
            Ok(host) => host,
            Err(error) => {
                let status = match error {
                    Rejection::Invalid => "400 Bad Request",
                    Rejection::Provider => "403 Forbidden",
                };
                client
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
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
                client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await?;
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
        fn limits_connect_to_public_https_push_providers() {
            assert_eq!(
                connect_host("CONNECT web.push.apple.com:443 HTTP/1.1\r\n\r\n").unwrap(),
                "web.push.apple.com"
            );
            for target in [
                "web.push.apple.com:80",
                "web.push.apple.com.example.org:443",
                "127.0.0.1:443",
            ] {
                assert!(matches!(
                    connect_host(&format!("CONNECT {target} HTTP/1.1\r\n\r\n")),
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
}

pub fn client_proxy() -> Result<Option<reqwest::Proxy>, Box<dyn Error>> {
    #[cfg(unix)]
    return linux::client_proxy();
    #[cfg(not(unix))]
    if std::env::var_os("PUSH_EGRESS_SOCKET").is_some_and(|path| !path.is_empty()) {
        Err("PUSH_EGRESS_SOCKET requires Unix socket support".into())
    } else {
        Ok(None)
    }
}

pub async fn run() -> Result<(), Box<dyn Error>> {
    #[cfg(unix)]
    return linux::run().await;
    #[cfg(not(unix))]
    Err("Push egress requires Unix socket support".into())
}
