use serde::Deserialize;
use std::{env, fs::File, io::Read, path::PathBuf, time::Duration};
use ureq::{Agent, http::Uri};

#[derive(Clone)]
pub struct Gateway {
    base: String,
    agent: Agent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    service: String,
    status: String,
    browser_connected: Option<bool>,
    #[serde(default)]
    manual_browser_start: bool,
}

#[derive(Deserialize)]
struct Ready {
    status: String,
}

pub struct Status {
    pub label: &'static str,
    pub can_start: bool,
}

impl Gateway {
    pub fn from_environment() -> Result<Self, &'static str> {
        let host = env::var("BROWSER_GATEWAY_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let host = if host == "::1" { "[::1]" } else { &host };
        let port = env::var("BROWSER_GATEWAY_PORT").unwrap_or_else(|_| "8788".into());
        let endpoint =
            env::var("BROWSER_GATEWAY_URL").unwrap_or_else(|_| format!("http://{host}:{port}/mcp"));
        Self::new(&endpoint)
    }

    pub fn new(endpoint: &str) -> Result<Self, &'static str> {
        const INVALID: &str = "Expected a loopback HTTP MCP URL";
        let uri: Uri = endpoint.parse().map_err(|_| INVALID)?;
        let authority = uri.authority().ok_or(INVALID)?;
        if uri.scheme_str() != Some("http")
            || !matches!(authority.host(), "127.0.0.1" | "localhost" | "[::1]")
            || authority.as_str().contains('@')
            || uri.path() != "/mcp"
            || uri.query().is_some()
            || endpoint.contains('#')
            || (authority.as_str() != authority.host()
                && !matches!(authority.port_u16(), Some(1..=65535)))
        {
            return Err(INVALID);
        }
        let agent = Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(3)))
            .build()
            .new_agent();
        Ok(Self {
            base: format!("http://{authority}"),
            agent,
        })
    }

    pub fn endpoint(&self) -> String {
        format!("{}/mcp", self.base)
    }

    fn health(&self) -> Option<Health> {
        let mut response = self
            .agent
            .get(format!("{}/healthz", self.base))
            .call()
            .ok()?;
        if response.status() != 200 {
            return None;
        }
        let h: Health = response
            .body_mut()
            .with_config()
            .limit(4096)
            .read_json()
            .ok()?;
        (h.service == "browser-gateway" && h.status == "ok").then_some(h)
    }

    pub fn status(&self) -> Status {
        let Some(h) = self.health() else {
            return Status {
                label: "Gateway unavailable",
                can_start: false,
            };
        };
        // Older gateways publish browser connectivity only on /readyz.
        let connected = h.browser_connected.or_else(|| {
            let mut r = self
                .agent
                .get(format!("{}/readyz", self.base))
                .call()
                .ok()?;
            let code = r.status().as_u16();
            let ready: Ready = r.body_mut().with_config().limit(4096).read_json().ok()?;
            match (code, ready.status.as_str()) {
                (200, "ready") => Some(true),
                (503, "not_ready") => Some(false),
                _ => None,
            }
        });
        Status {
            label: match connected {
                Some(true) => "Gateway online · Chrome connected",
                Some(false) => "Gateway online · Chrome disconnected",
                None => "Gateway online · Chrome status unknown",
            },
            can_start: h.manual_browser_start && connected == Some(false),
        }
    }

    pub fn start(&self) -> Result<(), &'static str> {
        let health = self.health().ok_or("Gateway unavailable")?;
        if health.browser_connected == Some(true) {
            return Ok(());
        }
        if !health.manual_browser_start {
            return Err("Manual start unavailable on this gateway");
        }
        let token = token()?;
        let r = self
            .agent
            .post(format!("{}/control/browser/start", self.base))
            .config()
            .timeout_global(Some(Duration::from_secs(45)))
            .build()
            .header("Authorization", format!("Bearer {token}"))
            .content_type("application/json")
            .send(r#"{"confirm":true}"#)
            .map_err(|_| "Start outcome unknown · refresh status")?;
        match r.status().as_u16() {
            200 => Ok(()),
            401 | 403 => Err("Start denied · check gateway credentials"),
            _ => Err("Chrome unavailable · check gateway logs"),
        }
    }
}

fn token() -> Result<String, &'static str> {
    let inherited = env::var("BROWSER_GATEWAY_TOKEN").ok();
    let path = env::var_os("BROWSER_GATEWAY_TOKEN_FILE").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let path = path.or_else(|| {
        if inherited.is_some() {
            return None;
        }
        env::var_os("HOME")
            .map(|home| PathBuf::from(home).join("Library/Application Support/Browsergator/token"))
            .filter(|file| file.is_file())
    });
    let value = if let Some(path) = path {
        if !path.is_absolute() {
            return Err("Token file path must be absolute");
        }
        let file = File::open(path).map_err(|_| "Cannot open token file")?;
        let meta = file.metadata().map_err(|_| "Cannot inspect token file")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return Err("Token file needs private permissions");
            }
        }
        if !meta.is_file() || meta.len() > 4096 {
            return Err("Invalid token file");
        }
        let mut s = String::new();
        file.take(4097)
            .read_to_string(&mut s)
            .map_err(|_| "Cannot read token file")?;
        s.trim().to_owned()
    } else {
        inherited.ok_or("Start requires gateway credentials")?
    };
    if value.len() < 24 || value.len() > 4096 || value.bytes().any(|b| !(33..127).contains(&b)) {
        return Err("Invalid gateway credentials");
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disconnected_status_only_reads_health() {
        use std::{
            io::{BufRead, BufReader, Write},
            net::TcpListener,
            thread,
        };
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = Gateway::new(&format!("http://{}/mcp", server.local_addr().unwrap())).unwrap();
        let probe = thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let reader = BufReader::new(&socket);
            let request: Vec<_> = reader
                .lines()
                .map(Result::unwrap)
                .take_while(|line| !line.is_empty())
                .collect();
            assert_eq!(request[0], "GET /healthz HTTP/1.1");
            assert!(
                !request
                    .iter()
                    .any(|h| h.to_lowercase().starts_with("authorization:"))
            );
            let body = r#"{"service":"browser-gateway","status":"ok","browserConnected":false,"manualBrowserStart":true}"#;
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let result = client.status();
        probe.join().unwrap();
        assert_eq!(result.label, "Gateway online · Chrome disconnected");
        assert!(result.can_start);
    }

    #[test]
    fn copies_only_a_local_mcp_endpoint() {
        for url in ["http://127.0.0.1:8788/mcp", "http://[::1]:8888/mcp"] {
            assert_eq!(Gateway::new(url).unwrap().endpoint(), url);
        }
        for url in [
            "http://127.0.0.1:8788/mcp?token=123",
            "http://secret@localhost/mcp",
            "https://example.com/mcp",
            "http://localhost/status",
            "http://localhost:99999/mcp",
            "http://localhost:bad/mcp",
            "http://localhost/mcp#fragment",
        ] {
            assert!(Gateway::new(url).is_err());
        }
    }
}
