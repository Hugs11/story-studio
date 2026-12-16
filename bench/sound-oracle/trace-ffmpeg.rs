// Proxy exclusivement diagnostique : ne jamais l'employer pour les temps.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\r', "\\r").replace('\n', "\\n").replace('\t', "\\t"))
}
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let input = args.windows(2).find(|a| a[0] == "-i").map(|a| a[1].clone());
    let size = input.as_ref().and_then(|p| std::fs::metadata(p).ok()).map_or(0, |m| m.len());
    let hash = input.as_ref().and_then(|p| {
        let output = Command::new("certutil.exe").args(["-hashfile", p, "SHA256"]).output().ok()?;
        String::from_utf8_lossy(&output.stdout).lines().map(str::trim).find(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())).map(str::to_owned)
    });
    let mut command = Command::new(std::env::var_os("SOUND_ORACLE_REAL_FFMPEG").expect("ffmpeg réel"));
    let mut child = command.args(&args).stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::piped()).spawn().unwrap();
    let mut errors = child.stderr.take().unwrap();
    let thread = std::thread::spawn(move || {
        let mut text = Vec::new();
        let mut buf = [0; 8192];
        loop {
            let n = errors.read(&mut buf).unwrap();
            if n == 0 { break; }
            std::io::stderr().write_all(&buf[..n]).unwrap();
            text.extend_from_slice(&buf[..n]);
        }
        String::from_utf8_lossy(&text).into_owned()
    });
    let status = child.wait().unwrap();
    let stderr = thread.join().unwrap();
    if let Some(input) = input {
        let dir = std::env::var_os("SOUND_ORACLE_TRACE_DIR").expect("trace dir");
        let path = std::path::Path::new(&dir).join(format!("{}.json", std::process::id()));
        let arguments = args.iter().map(|a| quoted(a)).collect::<Vec<_>>().join(",");
        std::fs::write(path, format!("{{\"input\":{},\"bytes\":{},\"sha256\":{},\"args\":[{}],\"stderr\":{},\"success\":{}}}", quoted(&input), size, hash.as_deref().map(quoted).unwrap_or("null".into()), arguments, quoted(&stderr), status.success())).unwrap();
    }
    std::process::exit(status.code().unwrap_or(1));
}
