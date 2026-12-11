use super::{
    iso, parse_iso, Events, Mode, QueryEvent, QueryHandle, QueryOutcome, Signal, StoreBackend,
    Version4,
};
use std::time::{Duration, Instant};

#[cfg(windows)]
pub(super) const URL: &str =
    "https://raw.githubusercontent.com/khiops/lasterm/store-publication/store-version.json";
const MAX_BYTES: usize = 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub(super) version: Option<Version4>,
    pub(super) checked_at: u64,
}

fn parse(body: &[u8]) -> Result<Snapshot, String> {
    let data: serde_json::Value =
        serde_json::from_slice(body).map_err(|_| "invalid manifest JSON")?;
    let version = match data.get("version") {
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(raw)) => {
            let version = Version4::parse(&format!("{raw}.0")).ok_or("invalid manifest version")?;
            if version.three() != *raw {
                return Err("invalid manifest version".into());
            }
            Some(version)
        }
        _ => return Err("missing manifest version".into()),
    };
    let date = data["checkedAt"].as_str().ok_or("missing manifest time")?;
    let checked_at = parse_iso(date)
        .filter(|time| iso(*time) == date)
        .ok_or("invalid manifest time")?;
    Ok(Snapshot {
        version,
        checked_at,
    })
}

async fn fetch(url: &reqwest::Url) -> Result<Snapshot, String> {
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "could not create HTTPS client")?;
    let mut response = client
        .get(url.clone())
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|_| "manifest request failed")?;
    if !response.status().is_success() {
        return Err(format!("manifest HTTP {}", response.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "manifest read failed")? {
        if chunk.len() > MAX_BYTES - body.len() {
            return Err("manifest is too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    parse(&body)
}

pub(super) struct Backend {
    pub(super) url: reqwest::Url,
    pub(super) installed: Version4,
    pub(super) capability: std::sync::Arc<dyn Fn() -> Signal + Send + Sync>,
}

struct Handle(tauri::async_runtime::JoinHandle<()>);
impl QueryHandle for Handle {
    fn cancel(&self) -> Result<(), String> {
        self.0.abort();
        Ok(())
    }

    fn releases_on_cancel(&self) -> bool {
        true
    }
}

impl StoreBackend for Backend {
    fn start_query(&self, events: Events, mode: Mode) -> Box<dyn QueryHandle> {
        let url = self.url.clone();
        let mut installed = self.installed;
        installed.0[3] = 0;
        let capability = self.capability.clone();
        Box::new(Handle(tauri::async_runtime::spawn(async move {
            events(QueryEvent::Started(Instant::now()));
            let outcome = match fetch(&url).await {
                Ok(snapshot) => {
                    let signal = if mode == Mode::Auto
                        && snapshot.version.is_some_and(|version| version > installed)
                    {
                        tauri::async_runtime::spawn_blocking(move || capability())
                            .await
                            .unwrap_or(Signal::Error)
                    } else {
                        Signal::Error
                    };
                    QueryOutcome::Manifest { snapshot, signal }
                }
                Err(error) => QueryOutcome::ManifestFailed(error),
            };
            events(QueryEvent::Answered(Instant::now()));
            events(QueryEvent::Finished(outcome));
        })))
    }
}

pub(super) fn fixture_url(raw: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(raw).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/store-version.json"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    fn serve_once(
        response: impl FnOnce(u16) -> String + Send + 'static,
    ) -> Result<Snapshot, String> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let sender = std::thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&mut client);
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            assert!(first.starts_with("GET /store-version.json HTTP/"));
            for line in reader.lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            client.write_all(response(port).as_bytes()).unwrap();
        });
        let url = fixture_url(&format!("http://127.0.0.1:{port}/store-version.json")).unwrap();
        let outcome = tauri::async_runtime::block_on(fetch(&url));
        sender.join().unwrap();
        outcome
    }

    #[test]
    fn a_valid_http_manifest_supplies_the_target_and_a_redirect_does_not() {
        let manifest = serve_once(|_| {
            let body = r#"{"version":"0.28.0","checkedAt":"2026-12-11T11:50:00Z"}"#;
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
        })
        .unwrap();
        assert_eq!(manifest.version, Some(Version4([0, 28, 0, 0])));
        let redirected = serve_once(|port| {
            format!("HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: http://127.0.0.1:{port}/other\r\n\r\n")
        });
        assert_eq!(redirected, Err("manifest HTTP 302".into()));
    }

    #[test]
    fn refuses_oversized_and_noncanonical_versions() {
        let large = serve_once(|_| {
            let body = format!(
                r#"{{"version":"0.28.0","checkedAt":"2026-12-11T11:50:00Z","extra":"{}"}}"#,
                " ".repeat(MAX_BYTES)
            );
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
        });
        assert_eq!(large, Err("manifest is too large".into()));
        for invalid in ["00.28.0", "0.65536.0", "0.28.0.0"] {
            let data = format!(r#"{{"version":"{invalid}","checkedAt":"2026-12-11T11:50:00Z"}}"#);
            assert_eq!(
                parse(data.as_bytes()),
                Err("invalid manifest version".into())
            );
        }
    }
}
