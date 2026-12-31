//! The engine against a mock hub over real sockets, a real folder, a clock the
//! test moves, and a disk the test can fail, or stop the app at, before or after
//! any of its steps.

use super::*;
use crate::download_disk::RealDisk;
use crate::uploads::{QuitGate, Step};
use std::io::Write;
use std::net::{Shutdown, TcpListener, TcpStream};

const SOURCE: &str = "/home/me/";
/// What the engine waits for bytes in the test of a silent hub.
const SILENCE: Duration = Duration::from_secs(1);
const DAY: u64 = 24 * 60 * 60 * 1000;
const START: u64 = 1_800_000_000_000;
const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;

// ── The hub ─────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Request {
    pub path: String,
    pub range: Option<String>,
    pub if_range: Option<String>,
    pub download: Option<String>,
    pub token: Option<String>,
}

/// How the hub answers one request; without one, as the content route does.
#[derive(Clone, Debug)]
pub(crate) enum Reply {
    /// This many bytes of the body, then the connection is cut.
    Cut(usize),
    /// This many, then nothing until `release` or the client leaves.
    Hold(usize),
    /// An error of the content route.
    Refuse(u16, &'static str),
    /// An error of the hub's own authentication, whose code stands alone.
    Unauthorized(u16, &'static str),
    /// A 206 with this Content-Range, and this many bytes of the file from there.
    Partial(String, usize, usize),
    NoEtag,
    /// The range asked, under the ETag of another version.
    OtherEtag,
    /// The whole file whatever the range asked, cut after this many bytes.
    WholeCut(usize),
    /// No header, until the client leaves.
    Mute,
    /// The connection cut before any header.
    Nothing,
}

#[derive(Default)]
struct HubState {
    files: HashMap<String, (Vec<u8>, String)>,
    replies: HashMap<String, VecDeque<Reply>>,
    /// What every request without a reply of its own gets.
    always: Option<Reply>,
    log: Vec<Request>,
    released: HashSet<String>,
    /// Answers on their way, and the most there were at once.
    open: Vec<String>,
    most: usize,
    /// Requests the client left before their end.
    left: Vec<String>,
    /// Send this many bytes at a time, each once the last ones are written.
    paced: Option<(usize, Arc<AtomicU64>)>,
    /// The bytes the app has written to its disk.
    written: Arc<AtomicU64>,
    epoch: u64,
}

pub(crate) struct Hub {
    port: u16,
    state: Arc<Mutex<HubState>>,
}

fn etag_of(bytes: &[u8], time: &str) -> String {
    format!("\"{:x}-{time}\"", bytes.len())
}

impl Hub {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(HubState::default()));
        let shared = state.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let shared = shared.clone();
                std::thread::spawn(move || {
                    let _ = answer(&shared, stream);
                });
            }
        });
        Self { port, state }
    }

    fn lock(&self) -> MutexGuard<'_, HubState> {
        self.state.lock().unwrap()
    }

    pub fn log(&self) -> Vec<Request> {
        self.lock().log.clone()
    }

    /// The names asked for since the last `forget`.
    pub fn asked(&self) -> Vec<String> {
        let names = self.log();
        names
            .iter()
            .map(|request| request.path[SOURCE.len()..].to_string())
            .collect()
    }

    pub fn forget(&self) {
        self.lock().log.clear();
    }

    pub fn reply(&self, name: &str, replies: impl IntoIterator<Item = Reply>) {
        self.lock()
            .replies
            .entry(format!("{SOURCE}{name}"))
            .or_default()
            .extend(replies);
    }

    pub fn always(&self, reply: Option<Reply>) {
        self.lock().always = reply;
    }

    pub fn release(&self, name: &str) {
        self.lock().released.insert(format!("{SOURCE}{name}"));
    }

    pub fn open(&self) -> Vec<String> {
        let mut open: Vec<String> = self
            .lock()
            .open
            .iter()
            .map(|path| path[SOURCE.len()..].to_string())
            .collect();
        open.sort();
        open
    }

    /// End every answer on its way.
    fn cut_all(&self) {
        self.lock().epoch += 1;
    }
}

fn head_of(stream: &mut TcpStream) -> io::Result<Option<String>> {
    let mut head = Vec::new();
    let mut byte = [0];
    while !head.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte)? == 0 {
            return Ok(None);
        }
        head.push(byte[0]);
    }
    Ok(Some(String::from_utf8(head).unwrap()))
}

fn answer(shared: &Mutex<HubState>, mut stream: TcpStream) -> io::Result<()> {
    stream.set_nodelay(true)?;
    while let Some(head) = head_of(&mut stream)? {
        let mut lines = head.split("\r\n");
        let target = lines.next().unwrap().split(' ').nth(1).unwrap();
        let url = reqwest::Url::parse(&format!("http://hub{target}")).unwrap();
        let headers: HashMap<String, String> = lines
            .filter_map(|line| line.split_once(": "))
            .map(|(name, value)| (name.to_lowercase(), value.to_string()))
            .collect();
        let path = url.query_pairs().next().unwrap().1.into_owned();
        let header = |name: &str| headers.get(name).cloned();
        let (reply, bytes, etag, epoch) = {
            let mut state = shared.lock().unwrap();
            state.log.push(Request {
                path: path.clone(),
                range: header("range"),
                if_range: header("if-range"),
                download: header("x-lasterm-download"),
                token: header("authorization"),
            });
            state.open.push(path.clone());
            state.most = state.most.max(state.open.len());
            let next = state.replies.get_mut(&path).and_then(VecDeque::pop_front);
            let (bytes, etag) = state
                .files
                .get(&path)
                .cloned()
                .unwrap_or_else(|| panic!("no such file on the host: {path}"));
            (
                next.or_else(|| state.always.clone()),
                bytes,
                etag,
                state.epoch,
            )
        };
        let whole = send(
            shared,
            &mut stream,
            (&path, epoch),
            reply,
            (&bytes, &etag),
            (header("range"), header("if-range")),
        );
        let mut state = shared.lock().unwrap();
        let at = state.open.iter().position(|open| *open == path).unwrap();
        state.open.remove(at);
        drop(state);
        if !matches!(whole, Ok(true)) {
            let _ = stream.shutdown(Shutdown::Both);
            return Ok(());
        }
    }
    Ok(())
}

/// True when the answer was sent whole, so that the connection can go on.
fn send(
    shared: &Mutex<HubState>,
    stream: &mut TcpStream,
    (path, epoch): (&str, u64),
    reply: Option<Reply>,
    (bytes, etag): (&[u8], &str),
    (range, if_range): (Option<String>, Option<String>),
) -> io::Result<bool> {
    let refusal = |stream: &mut TcpStream, status: u16, body: String| {
        write!(
            stream,
            "HTTP/1.1 {status} No\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
            body.len()
        )
        .map(|()| true)
    };
    let mut stop = usize::MAX;
    let mut holds = false;
    let mut ignores_range = false;
    let mut etag_line = format!("etag: {etag}\r\n");
    match reply {
        Some(Reply::Refuse(status, code)) => {
            let body = format!("{{\"error\":{{\"code\":\"{code}\",\"message\":\"said {code}\"}}}}");
            return refusal(stream, status, body);
        }
        Some(Reply::Unauthorized(status, code)) => {
            return refusal(stream, status, format!("{{\"error\":\"{code}\"}}"));
        }
        Some(Reply::Partial(content_range, from, count)) => {
            write!(
                stream,
                "HTTP/1.1 206 Partial Content\r\n{etag_line}content-range: {content_range}\r\ncontent-length: {count}\r\n\r\n",
            )?;
            stream.write_all(&bytes[from..from + count])?;
            return Ok(true);
        }
        Some(Reply::Nothing) => return Ok(false),
        Some(Reply::Mute) => {
            return hold(shared, stream, path, epoch).map(|_| false);
        }
        Some(Reply::NoEtag) => etag_line.clear(),
        Some(Reply::OtherEtag) => etag_line = "etag: \"1-ms9\"\r\n".to_string(),
        Some(Reply::Cut(at)) => stop = at,
        Some(Reply::WholeCut(at)) => {
            stop = at;
            ignores_range = true;
        }
        Some(Reply::Hold(at)) => {
            stop = at;
            holds = true;
        }
        None => {}
    }
    let from = range
        .filter(|_| if_range.as_deref() == Some(etag) && !ignores_range)
        .map(|range| {
            let from = range.strip_prefix("bytes=").unwrap();
            from.strip_suffix('-').unwrap().parse::<usize>().unwrap()
        });
    let body = &bytes[from.unwrap_or(0)..];
    match from {
        Some(from) => write!(
            stream,
            "HTTP/1.1 206 Partial Content\r\n{etag_line}content-range: bytes {from}-{}/{}\r\ncontent-length: {}\r\n\r\n",
            bytes.len() - 1,
            bytes.len(),
            body.len()
        )?,
        None => write!(
            stream,
            "HTTP/1.1 200 OK\r\n{etag_line}content-length: {}\r\n\r\n",
            body.len()
        )?,
    }
    let stop = stop.min(body.len());
    let (paced, app_wrote) = {
        let state = shared.lock().unwrap();
        (state.paced.clone(), state.written.clone())
    };
    let before = app_wrote.load(Ordering::SeqCst);
    match paced {
        None => stream.write_all(&body[..stop])?,
        Some((piece, written)) => {
            let before = written.load(Ordering::SeqCst);
            let mut sent = 0;
            while sent < stop {
                let next = piece.min(stop - sent);
                stream.write_all(&body[sent..sent + next])?;
                sent += next;
                while written.load(Ordering::SeqCst) < before + sent as u64 {
                    if shared.lock().unwrap().epoch != epoch {
                        return Ok(false);
                    }
                    std::thread::yield_now();
                }
            }
        }
    }
    if holds {
        if !hold(shared, stream, path, epoch)? {
            return Ok(false);
        }
        stream.write_all(&body[stop..])?;
        return Ok(true);
    }
    if stop < body.len() {
        // The app takes what came before the cut: an antivirus that filters
        // connections can lose the end of what a server sent just before closing.
        let started = std::time::Instant::now();
        while app_wrote.load(Ordering::SeqCst) < before + stop as u64
            && shared.lock().unwrap().epoch == epoch
            && started.elapsed() < Duration::from_secs(2)
        {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    Ok(stop == body.len())
}

/// Send nothing until `path` is released. False when the client left first.
fn hold(
    shared: &Mutex<HubState>,
    stream: &mut TcpStream,
    path: &str,
    epoch: u64,
) -> io::Result<bool> {
    stream.set_nonblocking(true)?;
    loop {
        {
            let mut state = shared.lock().unwrap();
            if state.epoch != epoch {
                return Ok(false);
            }
            if state.released.remove(path) {
                break;
            }
            let gone = match stream.peek(&mut [0]) {
                Ok(count) => count == 0,
                Err(error) => error.kind() != io::ErrorKind::WouldBlock,
            };
            if gone {
                state.left.push(path.to_string());
                return Ok(false);
            }
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    stream.set_nonblocking(false)?;
    Ok(true)
}

// ── The disk ────────────────────────────────────────────────────────────────

/// One step on the disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Op {
    Create(PathBuf),
    Cut(u64),
    Write(usize),
    Sync,
    /// A partial opened again.
    Open,
    TakeName(PathBuf),
    Replace(PathBuf),
    Link(PathBuf),
    Remove(PathBuf),
    CreateFolder(PathBuf),
    Record(String),
    Pause,
    /// A look at the destination folder.
    IsFolder,
}

impl Op {
    pub fn name(path: &Path) -> &str {
        path.file_name().unwrap().to_str().unwrap()
    }
    pub fn takes(&self, name: &str) -> bool {
        matches!(self, Op::TakeName(to) if Self::name(to) == name)
    }
    fn removes_a_partial(&self) -> bool {
        matches!(self, Op::Remove(path) if Self::name(path).ends_with(PARTIAL_END))
    }
    /// Whether it records a change of this kind.
    fn records(&self, change: &str) -> bool {
        matches!(self, Op::Record(lines) if lines.contains(&format!("\"do\":\"{change}\"")))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum When {
    Before,
    After,
}

pub(crate) enum Act {
    Go,
    Fail(io::Error),
    /// Go on once the test says so.
    Wait(Arc<AtomicBool>),
    /// The app ends here: nothing it does from now on happens.
    Die,
}

type Hook = Box<dyn FnMut(&Op, When) -> Act + Send>;

pub(crate) struct HookedDisk {
    hook: Mutex<Option<Hook>>,
    dead: AtomicBool,
    /// The destination folder is not there any more.
    pub missing: AtomicBool,
    /// The id of every file but a partial: a test cannot choose a real one.
    pub ids: Mutex<Option<FileId>>,
    /// Another program holds the partials: none can be identified.
    held: AtomicBool,
    /// The disk of the records is full: a line is written in part, then refused.
    fills_up: AtomicBool,
    written: Arc<AtomicU64>,
}

fn dead() -> io::Error {
    io::Error::other("the app has ended")
}

impl HookedDisk {
    pub fn new() -> Self {
        Self {
            hook: Mutex::new(None),
            dead: AtomicBool::new(false),
            missing: AtomicBool::new(false),
            ids: Mutex::new(None),
            held: AtomicBool::new(false),
            fills_up: AtomicBool::new(false),
            written: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn hook(&self, hook: impl FnMut(&Op, When) -> Act + Send + 'static) {
        *self.hook.lock().unwrap() = Some(Box::new(hook));
    }

    fn act(&self, op: &Op, when: When) -> io::Result<()> {
        let act = match self.hook.lock().unwrap().as_mut() {
            Some(hook) => hook(op, when),
            None => Act::Go,
        };
        match act {
            Act::Go => Ok(()),
            Act::Wait(go) => {
                wait("the test's word", || go.load(Ordering::SeqCst));
                self.alive()
            }
            Act::Fail(error) => Err(error),
            Act::Die => {
                self.dead.store(true, Ordering::SeqCst);
                Err(dead())
            }
        }
    }

    fn step<T>(&self, op: Op, act: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
        self.alive()?;
        self.act(&op, When::Before)?;
        let result = act()?;
        self.act(&op, When::After)?;
        Ok(result)
    }

    fn alive(&self) -> io::Result<()> {
        if self.dead.load(Ordering::SeqCst) {
            Err(dead())
        } else {
            Ok(())
        }
    }
}

impl Disk for HookedDisk {
    fn look(&self, path: &Path) -> io::Result<Seen> {
        self.alive()?;
        let seen = RealDisk.look(path)?;
        let partial = Op::name(path).ends_with(PARTIAL_END);
        if partial && matches!(seen, Seen::File(_)) && self.held.load(Ordering::SeqCst) {
            return Ok(Seen::File(None));
        }
        Ok(match (seen, *self.ids.lock().unwrap()) {
            (Seen::File(Some(known)), Some(id)) if !partial => {
                Seen::File(Some(Known { id, ..known }))
            }
            _ => seen,
        })
    }
    fn is_folder(&self, path: &Path) -> bool {
        let _ = self.act(&Op::IsFolder, When::Before);
        self.alive().is_ok() && !self.missing.load(Ordering::SeqCst) && RealDisk.is_folder(path)
    }
    fn create_partial(&self, path: &Path) -> io::Result<File> {
        self.step(Op::Create(path.into()), || RealDisk.create_partial(path))
    }
    fn open_partial(&self, path: &Path) -> io::Result<File> {
        self.step(Op::Open, || RealDisk.open_partial(path))
    }
    fn identify(&self, file: &File) -> io::Result<Known> {
        self.alive()?;
        RealDisk.identify(file)
    }
    fn cut(&self, file: &mut File, length: u64) -> io::Result<()> {
        self.step(Op::Cut(length), || RealDisk.cut(file, length))
    }
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        self.step(Op::Write(bytes.len()), || RealDisk.write(file, bytes))?;
        self.written.fetch_add(bytes.len() as u64, Ordering::SeqCst);
        Ok(())
    }
    fn sync(&self, file: &File) -> io::Result<()> {
        self.step(Op::Sync, || RealDisk.sync(file))
    }
    fn take_name(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step(Op::TakeName(to.into()), || RealDisk.take_name(from, to))
    }
    fn replace(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step(Op::Replace(to.into()), || RealDisk.replace(from, to))
    }
    fn link(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step(Op::Link(to.into()), || RealDisk.link(from, to))
    }
    fn remove(&self, path: &Path) -> io::Result<()> {
        self.step(Op::Remove(path.into()), || RealDisk.remove(path))
    }
    fn create_folder(&self, path: &Path) -> io::Result<()> {
        self.step(Op::CreateFolder(path.into()), || {
            RealDisk.create_folder(path)
        })
    }
    fn add_line(&self, record: &mut File, at: u64, line: &[u8]) -> io::Result<()> {
        if self.fills_up.load(Ordering::SeqCst) {
            // Up to the end of a line when there are several, else half of it.
            let first = line.iter().position(|byte| *byte == b'\n').unwrap() + 1;
            let fits = if first < line.len() { first } else { first / 2 };
            RealDisk.add_line(record, at, &line[..fits])?;
            return Err(io::ErrorKind::StorageFull.into());
        }
        let text = String::from_utf8(line.to_vec()).unwrap();
        self.step(Op::Record(text), || RealDisk.add_line(record, at, line))
    }
    fn pause(&self, _: Duration) {
        let _ = self.step(Op::Pause, || Ok(()));
    }
}

// ── The app around the engine ───────────────────────────────────────────────

/// What outlives the app: time, the hub's address, the token file.
struct Outside {
    port: u16,
    now: AtomicU64,
    wall: AtomicU64,
    reachable: AtomicBool,
    token: Mutex<String>,
    system_downloads: PathBuf,
    silence: Duration,
}

struct TestWorld {
    outside: Arc<Outside>,
    disk: Arc<HookedDisk>,
    client: reqwest::Client,
    updates: Arc<Mutex<Vec<Update>>>,
    gate: Arc<Mutex<(QuitGate, Vec<Step>)>>,
}

impl World for TestWorld {
    fn now(&self) -> Duration {
        Duration::from_millis(self.outside.now.load(Ordering::SeqCst))
    }
    fn wall(&self) -> u64 {
        self.outside.wall.load(Ordering::SeqCst)
    }
    fn disk(&self) -> &dyn Disk {
        &*self.disk
    }
    fn ask(&self, host_id: &str, path: &str) -> Result<Ask, WaitsFor> {
        if self.disk.alive().is_err() || !self.outside.reachable.load(Ordering::SeqCst) {
            return Err(WaitsFor::Hub);
        }
        let mut url = reqwest::Url::parse(&format!(
            "http://127.0.0.1:{}/api/hosts/{host_id}/files/content",
            self.outside.port
        ))
        .unwrap();
        url.query_pairs_mut().append_pair("path", path);
        Ok(Ask {
            client: self.client.clone(),
            url: url.to_string(),
            token: self.outside.token.lock().unwrap().clone(),
        })
    }
    fn locale(&self) -> &'static str {
        messages::ENGLISH
    }
    fn downloads_folder(&self) -> Option<PathBuf> {
        Some(self.outside.system_downloads.clone())
    }
    fn changed(&self, update: &Update) {
        self.updates.lock().unwrap().push(update.clone());
    }
    fn report(&self, rev: u64, report: Report) {
        let mut gate = self.gate.lock().unwrap();
        let step = gate.0.report_downloads(rev, report);
        gate.1.push(step);
    }
}

pub(crate) struct Bench {
    base: PathBuf,
    /// The destination folder.
    pub dest: PathBuf,
    pub hub: Hub,
    outside: Arc<Outside>,
    pub engine: Arc<Engine>,
    pub disk: Arc<HookedDisk>,
    updates: Arc<Mutex<Vec<Update>>>,
    pub gate: Arc<Mutex<(QuitGate, Vec<Step>)>>,
    settings: Option<(u32, u32)>,
}

#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
impl Drop for Bench {
    fn drop(&mut self) {
        self.disk.dead.store(true, Ordering::SeqCst);
        self.hub.cut_all();
        self.engine.lock().live.iter().for_each(Live::stop_all);
        let _ = std::fs::remove_dir_all(long_path(&self.base));
    }
}

/// `a/` is a folder, `a/b` a file in it.
pub(crate) fn plan(paths: &[&str]) -> Vec<PlanItem> {
    paths
        .iter()
        .map(|path| {
            let bare = path.trim_end_matches('/');
            let (parent, name) = bare
                .rsplit_once('/')
                .map_or((None, bare), |(parent, name)| (Some(parent), name));
            PlanItem {
                name: name.to_string(),
                parent: parent.map(|parent| {
                    let folder = format!("{parent}/");
                    paths.iter().position(|path| *path == folder).unwrap() as u32
                }),
                kind: if path.ends_with('/') {
                    Kind::Directory
                } else {
                    Kind::File
                },
                source: format!("{SOURCE}{bare}"),
                size: None,
            }
        })
        .collect()
}

/// Bytes that are nowhere the same twice within a few of them.
pub(crate) fn bytes(length: usize, seed: u32) -> Vec<u8> {
    let mut state = seed.wrapping_mul(2_654_435_761).max(1);
    (0..length)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect()
}

#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
impl Bench {
    /// The minute the app ships with: a busy machine never passes for a silent hub.
    pub fn new() -> Self {
        Self::with_silence(downloads::IDLE_LIMIT)
    }

    /// The client gives up an answer that stays silent for `silence`.
    fn with_silence(silence: Duration) -> Self {
        let base = std::env::temp_dir().join(format!("lasterm-840-s2-{}", downloads::random_hex()));
        let dest = base.join("here");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::create_dir_all(base.join("system downloads")).unwrap();
        let hub = Hub::new();
        let outside = Arc::new(Outside {
            port: hub.port,
            now: AtomicU64::new(0),
            wall: AtomicU64::new(START),
            reachable: AtomicBool::new(true),
            token: Mutex::new("first".to_string()),
            system_downloads: base.join("system downloads"),
            silence,
        });
        let (engine, disk, updates, gate) = Self::app(&outside, &base);
        hub.lock().written = disk.written.clone();
        Self {
            base,
            dest,
            hub,
            outside,
            engine,
            disk,
            updates,
            gate,
            settings: None,
        }
    }

    #[expect(clippy::type_complexity, reason = "the parts of a bench")]
    fn app(
        outside: &Arc<Outside>,
        base: &Path,
    ) -> (
        Arc<Engine>,
        Arc<HookedDisk>,
        Arc<Mutex<Vec<Update>>>,
        Arc<Mutex<(QuitGate, Vec<Step>)>>,
    ) {
        let disk = Arc::new(HookedDisk::new());
        let updates = Arc::new(Mutex::new(Vec::new()));
        let gate = Arc::new(Mutex::new((QuitGate::default(), Vec::new())));
        let client = downloads::download_client(
            crate::pinned_hub_tls_config(vec![0; 32]).unwrap(),
            reqwest::redirect::Policy::none(),
            outside.silence,
        )
        .unwrap();
        let world = TestWorld {
            outside: outside.clone(),
            disk: disk.clone(),
            client,
            updates: updates.clone(),
            gate: gate.clone(),
        };
        let engine = Engine::open(Box::new(world), base.join("state").join("downloads"));
        (engine, disk, updates, gate)
    }

    pub fn set(&mut self, max_concurrent: u32, keep_days: u32) {
        self.settings = Some((max_concurrent, keep_days));
        self.engine.set_settings(max_concurrent, keep_days);
    }

    /// The app is killed now, whatever it was doing.
    fn kill(&self) {
        self.disk.dead.store(true, Ordering::SeqCst);
        self.hub.cut_all();
        for live in &self.engine.lock().live {
            live.stop_all();
        }
        let engine = self.engine.clone();
        wait("the killed app's threads", move || {
            engine.lock().under_way == 0
        });
    }

    /// Kill the app, then start it again.
    pub fn restart(&mut self) {
        self.restart_with(|_| Act::Go);
    }

    /// The same, `hook` on the disk from the first step on.
    fn restart_with(&mut self, mut hook: impl FnMut(&Op) -> Act + Send + 'static) {
        self.kill();
        self.hub.forget();
        let (engine, disk, updates, gate) = Self::app(&self.outside, &self.base);
        self.engine = engine;
        self.disk = disk;
        self.hub.lock().written = self.disk.written.clone();
        self.disk.hook(move |op, when| {
            if when == When::Before {
                hook(op)
            } else {
                Act::Go
            }
        });
        self.updates = updates;
        self.gate = gate;
        // As `follow` does first.
        self.engine.clean_all();
        self.engine.tick();
    }

    /// The host has this file, last changed at `time`.
    pub fn host_file(&self, name: &str, bytes: &[u8], time: &str) {
        let etag = etag_of(bytes, time);
        self.hub
            .lock()
            .files
            .insert(format!("{SOURCE}{name}"), (bytes.to_vec(), etag));
    }

    fn records(&self) -> PathBuf {
        self.base.join("state").join("downloads")
    }

    pub fn record_files(&self) -> Vec<PathBuf> {
        records_in(&self.records())
    }

    pub fn request(&self, paths: &[&str]) -> StartRequest {
        StartRequest {
            folder_id: self.engine.chosen_folder(self.dest.clone()).folder_id,
            label: "docs".to_string(),
            host_id: "01HOST".to_string(),
            host_name: "raspberrypi".to_string(),
            terminal: "01TERMINAL".to_string(),
            items: plan(paths),
            count_id: None,
            existing: None,
        }
    }

    /// One file, where its save dialog put it.
    pub fn start_from_dialog(&self, path: &str, chosen: (Folder, String)) -> String {
        let mut request = self.request(&[path]);
        request.folder_id = chosen.0.folder_id;
        request.items[0].name = chosen.1;
        request.existing = Some(Answer::Replace);
        self.engine.start(request).unwrap()
    }

    /// Start without a count: nothing was answered.
    pub fn start(&self, paths: &[&str]) -> String {
        self.engine.start(self.request(paths)).unwrap()
    }

    /// Start as the card does, with its answer for what was counted.
    pub fn start_counted(&self, paths: &[&str], existing: Option<Answer>) -> String {
        let mut request = self.request(paths);
        let count = self
            .engine
            .count(&request.folder_id, &request.items)
            .unwrap();
        request.count_id = Some(count.count_id);
        request.existing = existing;
        self.engine.start(request).unwrap()
    }

    pub fn view(&self, id: &str) -> Listed {
        self.listed(id)
            .unwrap_or_else(|| panic!("{id} is not listed: {:?}", self.engine.whole()))
    }

    fn listed(&self, id: &str) -> Option<Listed> {
        let whole = self.engine.whole();
        whole
            .downloads
            .into_iter()
            .find(|listed| listed.download.id == id)
    }

    pub fn status(&self, id: &str) -> Status {
        self.view(id).download.status
    }

    pub fn items(&self, id: &str) -> Vec<&'static str> {
        self.view(id).items.iter().map(|item| item.state).collect()
    }

    pub fn order(&self, id: &str, order: Order) {
        self.engine.order(id, order).unwrap();
    }

    pub fn retry(&self, id: &str) {
        self.order(id, Order::Retry { items: None });
    }

    pub fn cancel(&self, id: &str) {
        self.order(id, Order::Cancel { items: None });
    }

    /// Give `answer` to the questions about these items, as shown now.
    pub fn answer(&self, id: &str, items: &[u32], answer: Answer) {
        let questions = self.questions(id, items);
        self.order(id, Order::Answer { questions, answer });
    }

    fn questions(&self, id: &str, items: &[u32]) -> Vec<Asked> {
        let view = self.view(id);
        items
            .iter()
            .map(|item| Asked {
                item: *item,
                question: view.items[*item as usize]
                    .question
                    .as_ref()
                    .unwrap_or_else(|| panic!("nothing asked about {item}: {view:?}"))
                    .number,
            })
            .collect()
    }

    pub fn advance(&self, time: Duration) {
        let time = time.as_millis() as u64;
        self.outside.now.fetch_add(time, Ordering::SeqCst);
        self.outside.wall.fetch_add(time, Ordering::SeqCst);
        self.engine.tick();
    }

    /// Follow the engine, the clock still, until `there`.
    pub fn until(&self, what: &str, there: impl Fn(&Self) -> bool) {
        let started = std::time::Instant::now();
        while !there(self) {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "never came: {what}; {:#?}; asked {:?}",
                self.engine.whole(),
                self.hub.log()
            );
            self.engine.tick();
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Until no file is under way: what is left waits for time, an answer or a click.
    pub fn until_still(&self) {
        self.until("everything still", |bench| {
            let now = bench.outside.now.load(Ordering::SeqCst);
            let inner = bench.engine.lock();
            let due = |live: &Live| live.next(Duration::from_millis(now)).is_some();
            // Between two files, the next is due and has no place yet.
            inner.under_way == 0 && !inner.live.iter().any(due)
        });
    }

    pub fn until_status(&self, id: &str, status: Status) {
        self.until(&format!("{status:?}"), |bench| bench.status(id) == status);
    }

    /// Let 5 s pass each time nothing is under way, until `id` has this status.
    fn until_status_with_time(&self, id: &str, status: Status) {
        self.until(&format!("{status:?}, with time"), |bench| {
            if bench.status(id) == status {
                return true;
            }
            if bench.engine.lock().under_way == 0 {
                bench.advance(Duration::from_secs(5));
            }
            false
        });
    }

    pub fn read(&self, name: &str) -> Option<Vec<u8>> {
        let mut path = self.dest.clone();
        path.extend(name.split('/'));
        std::fs::read(long_path(&path)).ok()
    }

    pub fn write(&self, name: &str, bytes: &[u8]) {
        let path = self.dest.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    /// Every path below the destination, folders with a last `/`.
    pub fn tree(&self) -> Vec<String> {
        fn walk(folder: &Path, prefix: &str, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(folder).unwrap() {
                let entry = entry.unwrap();
                let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
                if entry.file_type().unwrap().is_dir() {
                    found.push(format!("{name}/"));
                    walk(&entry.path(), &format!("{name}/"), found);
                } else {
                    found.push(name);
                }
            }
        }
        let mut found = Vec::new();
        walk(&long_path(&self.dest), "", &mut found);
        found.sort();
        found
    }

    /// The names of the partials directly in the destination.
    pub fn partials(&self) -> Vec<String> {
        self.tree()
            .into_iter()
            .filter(|name| name.ends_with(PARTIAL_END))
            .collect()
    }
}

fn wait(what: &str, there: impl Fn() -> bool) {
    let started = std::time::Instant::now();
    while !there() {
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "never came: {what}"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// End the app at the `count`th step that `picks`.
fn die_at(
    disk: &HookedDisk,
    when: When,
    count: usize,
    picks: impl Fn(&Op) -> bool + Send + 'static,
) {
    let mut seen = 0;
    disk.hook(move |op, now| {
        if now == when && picks(op) {
            seen += 1;
            if seen == count {
                return Act::Die;
            }
        }
        Act::Go
    });
}

/// The first cut or write of a partial from now on.
fn first_change(disk: &HookedDisk) -> Arc<Mutex<Option<Op>>> {
    let first = Arc::new(Mutex::new(None));
    let seen = first.clone();
    disk.hook(move |op, _| {
        if matches!(op, Op::Cut(_) | Op::Write(_)) {
            seen.lock().unwrap().get_or_insert_with(|| op.clone());
        }
        Act::Go
    });
    first
}

/// A step held until the test lets it go on.
#[derive(Clone, Default)]
pub(crate) struct Stopped {
    arrived: Arc<AtomicBool>,
    go: Arc<AtomicBool>,
}

impl Stopped {
    /// The first step that `picks`.
    pub fn at(disk: &HookedDisk, when: When, picks: impl Fn(&Op) -> bool + Send + 'static) -> Self {
        let stopped = Self::default();
        let held = stopped.clone();
        disk.hook(move |op, now| {
            if now == when && picks(op) && !held.arrived.swap(true, Ordering::SeqCst) {
                return Act::Wait(held.go.clone());
            }
            Act::Go
        });
        stopped
    }

    pub fn arrived(&self) {
        wait("the step to stop at", || {
            self.arrived.load(Ordering::SeqCst)
        });
    }

    pub fn go(&self) {
        self.go.store(true, Ordering::SeqCst);
    }
}

fn is_dead(bench: &Bench) -> bool {
    bench.disk.dead.load(Ordering::SeqCst)
}

pub(crate) fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

const PAUSE: Order = Order::Pause;
const NOW: Order = Order::PauseNow;

// ── AC7 ─────────────────────────────────────────────────────────────────────

#[test]
fn writes_the_tree() {
    let bench = Bench::new();
    bench.write("old/kept.txt", b"mine");
    let deep = bytes(300 * KIB, 1);
    for (name, content) in [
        ("old/new.txt", &b"new"[..]),
        ("a/b/deep.bin", &deep),
        ("a/nothing", b""),
        ("top.txt", b"top"),
    ] {
        bench.host_file(name, content, "ms1");
    }
    let id = bench.start(&[
        "old/",
        "a/",
        "a/b/",
        "a/empty/",
        "old/new.txt",
        "a/b/deep.bin",
        "a/nothing",
        "top.txt",
    ]);
    bench.until_status(&id, Status::Ended);
    assert_eq!(
        bench.tree(),
        [
            "a/",
            "a/b/",
            "a/b/deep.bin",
            "a/empty/",
            "a/nothing",
            "old/",
            "old/kept.txt",
            "old/new.txt",
            "top.txt"
        ]
    );
    assert_eq!(bench.read("a/b/deep.bin").unwrap(), deep);
    assert_eq!(bench.read("a/nothing").unwrap(), b"");
    assert_eq!(bench.read("old/kept.txt").unwrap(), b"mine");
    assert_eq!(bench.read("old/new.txt").unwrap(), b"new");
    assert_eq!(bench.read("top.txt").unwrap(), b"top");
}

/// Its path goes past what Windows takes without a prefix.
#[test]
fn writes_a_path_over_259_characters() {
    let bench = Bench::new();
    let folder = "f".repeat(180);
    let (outer, inner, file) = (
        format!("{folder}/"),
        format!("{folder}/{folder}/"),
        format!("{folder}/{folder}/{}.txt", "n".repeat(100)),
    );
    bench.host_file(&file, b"far down", "ms1");
    let id = bench.start(&[&outer, &inner, &file]);
    bench.until_status(&id, Status::Ended);
    assert_eq!(bench.items(&id), ["saved", "saved", "saved"]);
    assert_eq!(bench.read(&file).unwrap(), b"far down");
}

// ── AC8 ─────────────────────────────────────────────────────────────────────

mod keeps_to_the_limit_and_order {
    use super::*;

    const FILES: [&str; 5] = ["e", "a", "d", "b", "c"];

    fn five_files_twice(limit: u32) -> (Bench, String, String) {
        let mut bench = Bench::new();
        bench.set(limit, 7);
        for name in FILES {
            bench.host_file(name, name.as_bytes(), "ms1");
        }
        bench.hub.always(Some(Reply::Hold(0)));
        let first = bench.start(&FILES);
        let second = bench.start_counted(&FILES, None);
        (bench, first, second)
    }

    fn never_more_than(limit: u32) {
        let (bench, _, _) = five_files_twice(limit);
        let limit = limit as usize;
        bench.until("the limit", |bench| bench.hub.open().len() == limit);
        std::thread::sleep(Duration::from_millis(60));
        bench.engine.tick();
        assert_eq!(bench.hub.open().len(), limit);
        bench.until("ten files asked", |bench| {
            for name in bench.hub.open() {
                bench.hub.release(&name);
            }
            bench.hub.asked().len() == 10
        });
        assert_eq!(bench.hub.lock().most, limit);
    }

    #[test]
    fn one_at_once() {
        never_more_than(1);
    }

    #[test]
    fn three_at_once() {
        never_more_than(3);
    }

    #[test]
    fn in_the_order_of_the_downloads_then_of_the_plan() {
        let (bench, first, _) = five_files_twice(1);
        bench.hub.always(None);
        bench.hub.release("e");
        bench.until("ten files asked", |bench| bench.hub.log().len() == 10);
        let asked: Vec<(bool, String)> = bench
            .hub
            .log()
            .iter()
            .map(|request| {
                (
                    request.download.as_ref() == Some(&first),
                    request.path[SOURCE.len()..].to_string(),
                )
            })
            .collect();
        let expected: Vec<(bool, String)> = [true, false]
            .into_iter()
            .flat_map(|of_first| FILES.map(|name| (of_first, name.to_string())))
            .collect();
        assert_eq!(asked, expected);
    }

    #[test]
    fn a_paused_download_leaves_its_places() {
        let (bench, first, second) = five_files_twice(1);
        bench.until("the first file", |bench| bench.hub.open() == ["e"]);
        bench.order(&first, PAUSE);
        bench.hub.release("e");
        bench.until_status(&first, Status::Paused);
        bench.until("the other's first file", |bench| {
            bench.hub.log().last().unwrap().download.as_ref() == Some(&second)
        });
        assert_eq!(bench.hub.asked(), ["e", "e"]);
    }

    #[test]
    fn one_id_for_every_request_of_a_download() {
        let bench = Bench::new();
        let long = bytes(MIB, 2);
        bench.host_file("long", &long, "ms1");
        bench.host_file("short", b"short", "ms1");
        bench.hub.reply("long", [Reply::Cut(200 * KIB)]);
        let id = bench.start(&["long", "short"]);
        bench.until_status_with_time(&id, Status::Ended);
        let ids: Vec<Option<String>> = bench
            .hub
            .log()
            .into_iter()
            .map(|request| request.download)
            .collect();
        assert_eq!(ids, vec![Some(id.clone()); 3]);
        assert!(
            (1..=64).contains(&id.len())
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
        );
        let other = bench.start(&["short"]);
        assert_ne!(other, id);
    }

    #[test]
    fn a_download_whose_host_is_gone_gives_its_place_then_takes_the_next() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        for name in ["a", "b", "c"] {
            bench.host_file(name, name.as_bytes(), "ms1");
        }
        bench
            .hub
            .reply("a", [Reply::Refuse(409, "HOST_NOT_CONNECTED")]);
        bench.hub.reply("b", [Reply::Hold(0)]);
        let first = bench.start(&["a"]);
        bench.until_status(&first, Status::Waiting);
        let second = bench.start(&["b", "c"]);
        bench.until("the second's file", |bench| bench.hub.open() == ["b"]);
        bench.advance(Duration::from_secs(15));
        assert_eq!(bench.hub.asked(), ["a", "b"]);
        bench.hub.release("b");
        bench.until_status(&second, Status::Ended);
        assert_eq!(bench.hub.asked(), ["a", "b", "a", "c"]);
        assert_eq!(bench.items(&first), ["saved"]);
    }
}

// ── AC9 ─────────────────────────────────────────────────────────────────────

mod pause_lets_current_files_finish {
    use super::*;

    fn files(bench: &Bench, names: &[&str]) {
        for name in names {
            bench.host_file(name, name.as_bytes(), "ms1");
        }
    }

    #[test]
    fn two_finish_and_none_starts() {
        let bench = Bench::new();
        files(&bench, &["a", "b", "c", "d", "e"]);
        bench.hub.reply("a", [Reply::Hold(0)]);
        bench.hub.reply("b", [Reply::Hold(0)]);
        let id = bench.start(&["a", "b", "c", "d", "e"]);
        bench.until("two files", |bench| bench.hub.open() == ["a", "b"]);
        bench.order(&id, PAUSE);
        assert_eq!(bench.status(&id), Status::Pausing);
        bench.hub.release("a");
        bench.until("the first to finish", |bench| {
            bench.items(&id)[0] == "saved"
        });
        assert_eq!(bench.status(&id), Status::Pausing);
        bench.hub.release("b");
        bench.until_status(&id, Status::Paused);
        assert_eq!(
            bench.items(&id),
            ["saved", "saved", "waiting", "waiting", "waiting"]
        );
        bench.advance(Duration::from_secs(60));
        assert_eq!(bench.hub.log().len(), 2);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.hub.log().len(), 5);
        assert_eq!(bench.tree(), ["a", "b", "c", "d", "e"]);
    }

    #[test]
    fn it_ends_when_nothing_is_left() {
        let bench = Bench::new();
        files(&bench, &["a", "b"]);
        bench.hub.always(Some(Reply::Hold(0)));
        let id = bench.start(&["a", "b"]);
        bench.until("two files", |bench| bench.hub.open() == ["a", "b"]);
        bench.order(&id, PAUSE);
        bench.hub.release("a");
        bench.hub.release("b");
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved"]);
    }

    #[test]
    fn a_retry_waits_for_resume() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        files(&bench, &["a", "b", "c"]);
        bench.hub.reply("a", [Reply::Refuse(403, "PATH_FORBIDDEN")]);
        bench.hub.reply("b", [Reply::Hold(0)]);
        let id = bench.start(&["a", "b", "c"]);
        bench.until("the second file", |bench| bench.hub.open() == ["b"]);
        bench.order(&id, PAUSE);
        bench.hub.release("b");
        bench.until_status(&id, Status::Paused);
        bench.retry(&id);
        assert_eq!(bench.items(&id), ["waiting", "saved", "waiting"]);
        bench.advance(Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(bench.hub.asked(), ["a", "b"]);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.hub.asked(), ["a", "b", "a", "c"]);
    }

    #[test]
    fn an_answer_waits_for_resume() {
        let bench = Bench::new();
        files(&bench, &["a", "b"]);
        bench.write("a", b"old");
        bench.hub.reply("b", [Reply::Hold(0)]);
        let id = bench.start_counted(&["a", "b"], None);
        bench.until("the free one", |bench| bench.hub.open() == ["b"]);
        bench.order(&id, PAUSE);
        bench.hub.release("b");
        bench.until_status(&id, Status::Paused);
        bench.answer(&id, &[0], Answer::Replace);
        bench.advance(Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(bench.hub.asked(), ["b"]);
        assert_eq!(bench.read("a").unwrap(), b"old");
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"a");
    }

    #[test]
    fn a_hub_lost_meanwhile_leaves_it_paused() {
        for lost_before_an_answer in [false, true] {
            let bench = Bench::new();
            let long = bytes(MIB, 3);
            bench.host_file("a", &long, "ms1");
            let reply = if lost_before_an_answer {
                Reply::Mute
            } else {
                Reply::Hold(200 * KIB)
            };
            bench.hub.reply("a", [reply]);
            let id = bench.start(&["a"]);
            bench.until("the file", |bench| bench.hub.open() == ["a"]);
            bench.order(&id, PAUSE);
            bench.outside.reachable.store(false, Ordering::SeqCst);
            bench.hub.cut_all();
            bench.until_status(&id, Status::Paused);
            assert_eq!(bench.items(&id), ["waiting"]);
        }
    }
}

// ── AC10 ────────────────────────────────────────────────────────────────────

mod pause_now_continues_from_the_bytes_kept {
    use super::*;

    /// A file of 3 MiB, of which the hub sent one and holds the rest back:
    /// nothing but an order ends its request during the test.
    fn at_one_mebibyte() -> (Bench, String, Vec<u8>) {
        let bench = Bench::new();
        let content = bytes(3 * MIB, 4);
        bench.host_file("big", &content, "ms1");
        bench.hub.reply("big", [Reply::Hold(MIB)]);
        let id = bench.start(&["big"]);
        bench.until("1 MiB", |bench| {
            bench.view(&id).download.written == MIB as u64
        });
        (bench, id, content)
    }

    fn paused_at_one_mebibyte() -> (Bench, String, Vec<u8>) {
        let (bench, id, content) = at_one_mebibyte();
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.hub.forget();
        (bench, id, content)
    }

    fn resumed(bench: &Bench, id: &str, content: &[u8]) -> Vec<Request> {
        bench.order(id, Order::Resume);
        bench.until_status(id, Status::Ended);
        assert_eq!(bench.tree(), ["big"]);
        assert!(bench.read("big").unwrap() == content);
        bench.hub.log()
    }

    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn partial_length(bench: &Bench) -> u64 {
        let partial = bench.dest.join(&bench.partials()[0]);
        std::fs::metadata(partial).unwrap().len()
    }

    fn continues_from_there(bench: &Bench, id: &str, content: &[u8]) {
        bench.until_status(id, Status::Paused);
        // The hub still holds the next bytes back: it saw the client leave.
        bench.until("the request to end", |bench| {
            bench.hub.lock().left == [format!("{SOURCE}big")]
        });
        assert_eq!(partial_length(bench), MIB as u64);
        bench.hub.forget();
        let asked = resumed(bench, id, content);
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0].range.as_deref(), Some("bytes=1048576-"));
        assert_eq!(asked[0].if_range.as_deref(), Some("\"300000-ms1\""));
    }

    #[test]
    fn pressed_first() {
        let (bench, id, content) = at_one_mebibyte();
        bench.order(&id, NOW);
        continues_from_there(&bench, &id, &content);
    }

    #[test]
    fn pressed_while_pausing() {
        let (bench, id, content) = at_one_mebibyte();
        bench.order(&id, PAUSE);
        bench.engine.tick();
        assert_eq!(bench.status(&id), Status::Pausing);
        bench.order(&id, NOW);
        continues_from_there(&bench, &id, &content);
    }

    #[test]
    fn a_file_already_whole_is_placed() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        bench.host_file("a", b"whole", "ms1");
        bench.host_file("b", b"b", "ms1");
        let last_byte = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
        let id = bench.start(&["a", "b"]);
        last_byte.arrived();
        bench.order(&id, NOW);
        last_byte.go();
        bench.until_status(&id, Status::Paused);
        assert_eq!(bench.items(&id), ["saved", "waiting"]);
        assert_eq!(bench.tree(), ["a"]);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn another_file_under_its_name_is_not_placed() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        let last_byte = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
        let id = bench.start(&["a"]);
        last_byte.arrived();
        let partial = bench.partials()[0].clone();
        std::fs::rename(bench.dest.join(&partial), bench.base.join("moved")).unwrap();
        bench.write(&partial, b"others");
        last_byte.go();
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
        assert_eq!(bench.read(&partial).unwrap(), b"others");
    }

    #[test]
    fn what_is_past_the_length_recorded_is_cut() {
        let (bench, id, content) = paused_at_one_mebibyte();
        let partial = bench.partials()[0].clone();
        let mut longer = bench.read(&partial).unwrap();
        longer.extend([7; 1000]);
        bench.write(&partial, &longer);
        let first = first_change(&bench.disk);
        let asked = resumed(&bench, &id, &content);
        assert_eq!(asked[0].range.as_deref(), Some("bytes=1048576-"));
        assert_eq!(*first.lock().unwrap(), Some(Op::Cut(1_048_576)));
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn without_its_partial_it_starts_from_zero_in_a_new_one() {
        for shorter in [false, true] {
            let (bench, id, content) = paused_at_one_mebibyte();
            let partial = bench.partials()[0].clone();
            if shorter {
                let kept = bench.read(&partial).unwrap();
                bench.write(&partial, &kept[..MIB / 2]);
            } else {
                std::fs::remove_file(bench.dest.join(&partial)).unwrap();
            }
            let created = Arc::new(Mutex::new(Vec::new()));
            let names = created.clone();
            bench.disk.hook(move |op, _| {
                if let Op::Create(path) = op {
                    names.lock().unwrap().push(Op::name(path).to_string());
                }
                Act::Go
            });
            let asked = resumed(&bench, &id, &content);
            assert_eq!(asked[0].range, None);
            assert!(!created.lock().unwrap().is_empty());
            assert!(!created.lock().unwrap().contains(&partial));
        }
    }
}

// ── AC11 ────────────────────────────────────────────────────────────────────

mod a_pause_holds {
    use super::*;

    fn paused() -> (Bench, String) {
        let bench = Bench::new();
        bench.host_file("a", &bytes(MIB, 5), "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("a", [Reply::Hold(200 * KIB)]);
        let id = bench.start(&["a", "b"]);
        bench.until("some bytes", |bench| {
            bench.items(&id)[1] == "saved" && bench.view(&id).items[0].written == 200 * KIB as u64
        });
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.hub.forget();
        (bench, id)
    }

    fn still_paused(bench: &Bench, id: &str) {
        for _ in 0..20 {
            bench.advance(Duration::from_secs(5));
        }
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(bench.status(id), Status::Paused);
        assert_eq!(bench.hub.log(), []);
    }

    #[test]
    fn through_a_lost_connection() {
        let (bench, id) = paused();
        bench.outside.reachable.store(false, Ordering::SeqCst);
        still_paused(&bench, &id);
        bench.outside.reachable.store(true, Ordering::SeqCst);
        still_paused(&bench, &id);
    }

    #[test]
    fn through_a_restart() {
        let (mut bench, id) = paused();
        bench.restart();
        still_paused(&bench, &id);
        assert_eq!(bench.view(&id).items[0].written, 200 * KIB as u64);
        assert_eq!(bench.view(&id).download.terminal, "01TERMINAL");
    }

    /// The app ended in the middle of a line of the record.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn through_a_kill_that_cut_its_record() {
        let (mut bench, id) = paused();
        bench.kill();
        let record = bench.record_files()[0].clone();
        let mut lines = std::fs::read(&record).unwrap();
        lines.extend(b"{\"do\":\"mode\",\"mo");
        std::fs::write(&record, lines).unwrap();
        // What is recorded next does not join the piece left there.
        for _ in 0..2 {
            bench.restart();
            still_paused(&bench, &id);
            bench.hub.reply("a", [Reply::Hold(0)]);
            bench.order(&id, Order::Resume);
            bench.until("the request", |bench| bench.hub.open() == ["a"]);
            assert_eq!(bench.hub.log()[0].range.as_deref(), Some("bytes=204800-"));
            bench.order(&id, NOW);
            bench.until_status(&id, Status::Paused);
        }
    }
}

// ── AC12 ────────────────────────────────────────────────────────────────────

mod continues_after_a_lost_connection {
    use super::*;

    fn one_file(length: usize) -> (Bench, Vec<u8>) {
        let bench = Bench::new();
        let content = bytes(length, 6);
        bench.host_file("a", &content, "ms1");
        (bench, content)
    }

    /// 15 s by steps of 5: the file is there without a click.
    fn whole_within_15_s(bench: &Bench, id: &str, content: &[u8]) {
        for _ in 0..3 {
            bench.advance(Duration::from_secs(5));
            bench.until_still();
        }
        assert_eq!(bench.status(id), Status::Ended);
        assert_eq!(bench.items(id), ["saved"]);
        assert!(bench.read("a").unwrap() == content);
    }

    #[test]
    fn the_hub_unreachable() {
        let (bench, content) = one_file(KIB);
        bench.outside.reachable.store(false, Ordering::SeqCst);
        let id = bench.start(&["a"]);
        for _ in 0..100 {
            bench.until_still();
            assert_eq!(bench.status(&id), Status::Waiting);
            assert_eq!(bench.view(&id).download.waits_for, Some(WaitsFor::Hub));
            bench.advance(Duration::from_secs(5));
        }
        bench.until_still();
        bench.outside.reachable.store(true, Ordering::SeqCst);
        whole_within_15_s(&bench, &id, &content);
    }

    #[test]
    fn the_connection_cut_before_an_answer() {
        let (bench, content) = one_file(KIB);
        bench.hub.always(Some(Reply::Nothing));
        let id = bench.start(&["a"]);
        for _ in 0..10 {
            bench.until_still();
            assert_eq!(bench.status(&id), Status::Waiting);
            bench.advance(Duration::from_secs(5));
        }
        bench.until_still();
        bench.hub.always(None);
        whole_within_15_s(&bench, &id, &content);
    }

    #[test]
    fn the_host_not_connected_for_ten_minutes() {
        let (bench, content) = one_file(KIB);
        bench
            .hub
            .always(Some(Reply::Refuse(409, "HOST_NOT_CONNECTED")));
        let id = bench.start(&["a"]);
        for _ in 0..120 {
            bench.until_still();
            assert_eq!(bench.status(&id), Status::Waiting);
            assert_eq!(bench.view(&id).download.waits_for, Some(WaitsFor::Host));
            bench.advance(Duration::from_secs(5));
        }
        bench.until_still();
        bench.hub.always(None);
        whole_within_15_s(&bench, &id, &content);
    }

    #[test]
    fn cut_under_64_kib_it_is_asked_whole() {
        let (bench, content) = one_file(100 * KIB);
        bench.hub.reply("a", [Reply::Cut(10 * KIB)]);
        let id = bench.start(&["a"]);
        bench.until_still();
        assert_eq!(bench.view(&id).items[0].written, 10 * KIB as u64);
        whole_within_15_s(&bench, &id, &content);
        let ranges: Vec<_> = bench.hub.log().into_iter().map(|it| it.range).collect();
        assert_eq!(ranges, [None, None]);
    }

    #[test]
    fn cut_at_1_mib_it_is_asked_from_its_byte() {
        let (bench, content) = one_file(3 * MIB);
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        let id = bench.start(&["a"]);
        bench.until_still();
        assert_eq!(bench.view(&id).items[0].written, MIB as u64);
        whole_within_15_s(&bench, &id, &content);
        assert_eq!(bench.hub.log()[1].range.as_deref(), Some("bytes=1048576-"));
    }

    /// Until the next try, nobody knows whether the host is there.
    #[test]
    fn cut_it_says_that_it_waits() {
        let (bench, content) = one_file(2 * MIB);
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        let id = bench.start(&["a"]);
        bench.until_still();
        let view = bench.view(&id).download;
        assert_eq!(
            (view.status, view.waits_for),
            (Status::Waiting, Some(WaitsFor::Host))
        );
        whole_within_15_s(&bench, &id, &content);
    }

    #[test]
    fn while_another_file_goes_on() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        bench.host_file("long", &bytes(2 * MIB, 5), "ms1");
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("long", [Reply::Hold(MIB)]);
        bench.hub.reply(
            "a",
            [
                Reply::Refuse(409, "HOST_NOT_CONNECTED"),
                Reply::Refuse(409, "HOST_NOT_CONNECTED"),
            ],
        );
        let id = bench.start(&["long", "a", "b"]);
        // First: an answer ends the wait another file's refusal started.
        bench.until("the long file's bytes", |bench| {
            bench.view(&id).items[0].written == MIB as u64
        });
        bench.set(2, 7);
        for asked in [2, 3] {
            bench.until("the refusal", |bench| {
                bench.hub.log().len() == asked && bench.engine.lock().under_way == 1
            });
            bench.advance(Duration::from_secs(5));
        }
        bench.until("the others", |bench| {
            bench.items(&id) == ["under_way", "saved", "saved"]
        });
        assert_eq!(bench.hub.open(), ["long"]);
    }

    #[test]
    fn a_time_in_another_unit_starts_from_zero() {
        let (bench, _) = one_file(2 * MIB);
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        let id = bench.start(&["a"]);
        bench.until_still();
        // Changed as well, which the other unit does not tell.
        let content = bytes(2 * MIB, 26);
        bench.host_file("a", &content, "s1");
        whole_within_15_s(&bench, &id, &content);
        assert_eq!(bench.hub.log().len(), 2);
    }

    #[test]
    fn a_removed_host_fails_what_is_left() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        for name in ["a", "b", "c"] {
            bench.host_file(name, name.as_bytes(), "ms1");
        }
        bench.hub.reply("b", [Reply::Refuse(404, "HOST_NOT_FOUND")]);
        let id = bench.start(&["a", "b", "c"]);
        bench.until_status(&id, Status::Ended);
        bench.advance(Duration::from_secs(60));
        assert_eq!(bench.items(&id), ["saved", "failed", "failed"]);
        for item in &bench.view(&id).items[1..] {
            assert_eq!(
                item.reason.as_deref(),
                Some("The host was removed from Lasterm")
            );
        }
        assert_eq!(bench.hub.asked(), ["a", "b"]);
    }

    #[test]
    fn a_removed_host_leaves_no_partial() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        for name in ["a", "b"] {
            bench.host_file(name, &bytes(200 * KIB, 27), "ms1");
            bench.hub.reply(name, [Reply::Cut(100 * KIB)]);
        }
        let id = bench.start(&["a", "b"]);
        bench.until_still();
        assert_eq!(bench.partials().len(), 2);
        bench.hub.reply("a", [Reply::Refuse(404, "HOST_NOT_FOUND")]);
        bench.advance(Duration::from_secs(5));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed", "failed"]);
        assert_eq!(bench.tree(), [""; 0]);
    }

    /// Whole before the host went, and waiting for its place behind another file.
    #[test]
    fn a_removed_host_does_not_fail_a_whole_file_that_waits() {
        let mut bench = Bench::new();
        bench.host_file("x", b"x", "ms1");
        bench.host_file("a", b"a", "ms1");
        bench.hub.reply("x", [Reply::Hold(0)]);
        bench.hub.reply("a", [Reply::Hold(0)]);
        die_at(&bench.disk, When::Before, 1, |op| op.takes("a"));
        let id = bench.start(&["x", "a"]);
        bench.until("both requests", |bench| bench.hub.open().len() == 2);
        bench.hub.release("a");
        bench.until("the kill", is_dead);
        bench.restart();
        bench.set(1, 7);
        bench.hub.reply("x", [Reply::Refuse(404, "HOST_NOT_FOUND")]);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed", "saved"]);
        assert_eq!(bench.read("a").unwrap(), b"a");
        assert_eq!(bench.hub.asked(), ["x"]);
    }

    /// Another program holds the partial for a moment: its bytes are kept.
    #[test]
    fn a_partial_held_for_a_moment_is_continued() {
        for as_it_is_opened in [true, false] {
            let (bench, content) = one_file(2 * MIB);
            bench.hub.reply("a", [Reply::Cut(MIB)]);
            let id = bench.start(&["a"]);
            bench.until_still();
            bench.hub.forget();
            if as_it_is_opened {
                bench.disk.hook(|op, when| match op {
                    Op::Open if when == When::Before => Act::Fail(denied()),
                    _ => Act::Go,
                });
            } else {
                bench.disk.held.store(true, Ordering::SeqCst);
            }
            bench.advance(Duration::from_secs(5));
            bench.until_still();
            assert_eq!(bench.items(&id), ["waiting"]);
            bench.disk.hook(|_, _| Act::Go);
            bench.disk.held.store(false, Ordering::SeqCst);
            whole_within_15_s(&bench, &id, &content);
            let last = bench.hub.log().last().unwrap().clone();
            assert_eq!(last.range.as_deref(), Some("bytes=1048576-"));
        }
    }

    #[test]
    fn a_removed_host_still_lets_a_whole_file_be_placed() {
        let mut bench = Bench::new();
        bench.set(1, 7);
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("a", [Reply::Hold(0)]);
        bench.hub.reply("b", [Reply::Refuse(404, "HOST_NOT_FOUND")]);
        let id = bench.start(&["a", "b"]);
        bench.until("the first file", |bench| bench.hub.open() == ["a"]);
        bench.write("a", b"appeared");
        bench.hub.release("a");
        bench.until("the second to fail", |bench| {
            bench.items(&id) == ["asking", "failed"]
        });
        bench.answer(&id, &[0], Answer::KeepBoth);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "failed"]);
        assert_eq!(bench.read("a (2)").unwrap(), b"a");
        assert_eq!(bench.hub.asked(), ["a", "b"]);
    }

    #[test]
    fn a_silent_response_is_given_up() {
        assert_eq!(downloads::IDLE_LIMIT, Duration::from_secs(60));
        for silent in [Reply::Mute, Reply::Hold(0), Reply::Hold(10)] {
            let bench = Bench::with_silence(SILENCE);
            let content = bytes(KIB, 6);
            bench.host_file("a", &content, "ms1");
            bench.hub.reply("a", [silent]);
            let id = bench.start(&["a"]);
            bench.until("the request", |bench| !bench.hub.log().is_empty());
            bench.until_still();
            assert_eq!(bench.items(&id), ["waiting"]);
            whole_within_15_s(&bench, &id, &content);
            assert_eq!(bench.hub.log().len(), 2);
        }
    }

    fn waits_and_keeps(reply: Reply, why: WaitsFor) {
        let (bench, content) = one_file(2 * MIB);
        bench.hub.reply("a", [Reply::Cut(MIB), reply]);
        let id = bench.start(&["a"]);
        bench.until_still();
        bench.advance(Duration::from_secs(5));
        bench.until_still();
        let view = bench.view(&id).download;
        assert_eq!((view.status, view.waits_for), (Status::Waiting, Some(why)));
        assert_eq!(view.written, MIB as u64);
        whole_within_15_s(&bench, &id, &content);
        assert_eq!(bench.hub.log()[2].range.as_deref(), Some("bytes=1048576-"));
    }

    #[test]
    fn a_token_refused_or_unchecked_waits() {
        for reply in [
            Reply::Unauthorized(401, "AUTH_REQUIRED"),
            Reply::Unauthorized(401, "AUTH_INVALID"),
            Reply::Unauthorized(503, "AUTH_UNAVAILABLE"),
        ] {
            waits_and_keeps(reply, WaitsFor::Token);
        }
    }

    #[test]
    fn file_transfers_turned_off_wait() {
        waits_and_keeps(
            Reply::Refuse(404, "FILE_TRANSFER_DISABLED"),
            WaitsFor::FileTransfer,
        );
    }

    #[test]
    fn each_try_takes_the_current_token() {
        let (bench, content) = one_file(KIB);
        bench
            .hub
            .reply("a", [Reply::Unauthorized(401, "AUTH_INVALID")]);
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Waiting);
        *bench.outside.token.lock().unwrap() = "second".to_string();
        whole_within_15_s(&bench, &id, &content);
        let tokens: Vec<_> = bench.hub.log().into_iter().map(|it| it.token).collect();
        assert_eq!(
            tokens,
            [
                Some("Bearer first".to_string()),
                Some("Bearer second".to_string())
            ]
        );
    }
}

// ── AC13 ────────────────────────────────────────────────────────────────────

mod gives_up_a_file_that_never_advances {
    use super::*;

    /// A file of 3 MiB answered so, then another file.
    fn run(replies: impl IntoIterator<Item = Reply>) -> (Bench, String, Vec<u8>) {
        let mut bench = Bench::new();
        bench.set(1, 7);
        let content = bytes(3 * MIB, 7);
        bench.host_file("a", &content, "ms1");
        bench.host_file("next", b"next", "ms1");
        bench.hub.reply("a", replies);
        let id = bench.start(&["a", "next"]);
        (bench, id, content)
    }

    fn fails_after(replies: impl IntoIterator<Item = Reply>, requests: usize) {
        let (bench, id, _) = run(replies);
        bench.until_status_with_time(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed", "saved"]);
        assert_eq!(bench.tree(), ["next"]);
        let asked = bench.hub.asked();
        assert_eq!(asked.iter().filter(|name| *name == "a").count(), requests);
    }

    #[test]
    fn three_responses_without_a_new_byte() {
        fails_after(
            [Reply::Cut(MIB), Reply::Cut(0), Reply::Cut(0), Reply::Cut(0)],
            4,
        );
    }

    #[test]
    fn starting_from_zero_is_no_progress() {
        fails_after(
            [
                Reply::Cut(MIB),
                Reply::WholeCut(MIB / 2),
                Reply::Cut(100 * KIB),
                Reply::Cut(100 * KIB),
            ],
            4,
        );
    }

    #[test]
    fn a_response_without_an_etag_brings_nothing() {
        fails_after([Reply::NoEtag, Reply::NoEtag, Reply::NoEtag], 3);
    }

    fn unusable(replies: [Reply; 3]) {
        let (bench, id, content) = run([Reply::Cut(MIB)].into_iter().chain(replies));
        bench.until_still();
        for _ in 0..2 {
            bench.advance(Duration::from_secs(5));
            bench.until("a request", |bench| bench.engine.lock().under_way == 0);
        }
        let partial = bench.read(&bench.partials()[0]).unwrap();
        assert!(partial == content[..MIB]);
        assert_eq!(bench.items(&id)[0], "waiting");
        bench.until_status_with_time(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed", "saved"]);
        assert_eq!(bench.tree(), ["next"]);
    }

    #[test]
    fn three_ranges_that_were_not_asked() {
        let wrong = |range: &str, count| Reply::Partial(range.to_string(), MIB, count);
        unusable([
            wrong("bytes 1048576-2097151/3145728", MIB),
            wrong("bytes 1048576-3145727/4194304", 2 * MIB),
            wrong("bytes 1048576-3145726/3145728", 2 * MIB),
        ]);
    }

    #[test]
    fn three_right_ranges_of_another_version() {
        unusable([0; 3].map(|_| Reply::OtherEtag));
    }

    #[test]
    fn three_416() {
        unusable([0; 3].map(|_| Reply::Refuse(416, "RANGE_NOT_SATISFIABLE")));
    }

    #[test]
    fn three_failed_accesses_on_the_host() {
        unusable([0; 3].map(|_| Reply::Refuse(502, "FILE_ACCESS_FAILED")));
    }

    #[test]
    fn the_whole_file_after_a_range_is_written_from_zero() {
        let (bench, id, content) = run([Reply::Cut(MIB), Reply::WholeCut(usize::MAX)]);
        bench.until_still();
        let first = first_change(&bench.disk);
        bench.until_status_with_time(&id, Status::Ended);
        assert_eq!(*first.lock().unwrap(), Some(Op::Cut(0)));
        assert_eq!(bench.items(&id), ["saved", "saved"]);
        assert!(bench.read("a").unwrap() == content);
    }

    #[test]
    fn another_unit_starts_a_new_count() {
        let (bench, id, content) = run([Reply::Cut(MIB), Reply::Cut(0), Reply::Cut(0)]);
        bench.until_still();
        for _ in 0..2 {
            bench.advance(Duration::from_secs(5));
            bench.until_still();
        }
        // Two in vain so far: the first one of the other unit is no third.
        bench.host_file("a", &content, "s1");
        bench.hub.reply("a", [Reply::Cut(0)]);
        bench.hub.reply("a", [0; 4].map(|_| Reply::Cut(100 * KIB)));
        bench.until_status_with_time(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved"]);
        assert!(bench.read("a").unwrap() == content);
        assert_eq!(bench.hub.log().len(), 10);
    }

    #[test]
    fn a_wait_in_between_changes_no_count() {
        fails_after(
            [
                Reply::Cut(0),
                Reply::Cut(0),
                Reply::Refuse(409, "HOST_NOT_CONNECTED"),
                Reply::Cut(0),
            ],
            4,
        );
    }
}

// ── AC14 ────────────────────────────────────────────────────────────────────

mod a_changed_file {
    use super::*;

    const CHANGED: &str = "The file changed while it was read";

    fn run(first: Reply) -> (Bench, String, Vec<u8>) {
        let bench = Bench::new();
        let old = bytes(2 * MIB, 8);
        bench.host_file("a", &old, "ms1");
        bench.hub.reply("a", [first]);
        let id = bench.start(&["a"]);
        bench.until("1 MiB", |bench| {
            bench.view(&id).download.written == MIB as u64
        });
        (bench, id, old)
    }

    fn change(bench: &Bench, seed: u32) -> Vec<u8> {
        let new = bytes(2 * MIB + seed as usize, seed);
        bench.host_file("a", &new, &format!("ms{seed}"));
        new
    }

    fn failed(bench: &Bench, id: &str) {
        bench.until_status_with_time(id, Status::Ended);
        let view = bench.view(id);
        assert_eq!(view.items[0].state, "failed");
        assert_eq!(view.items[0].reason.as_deref(), Some(CHANGED));
        assert_eq!(bench.tree(), [""; 0]);
    }

    #[test]
    fn continuing_by_itself_it_fails() {
        let (bench, id, _) = run(Reply::Hold(MIB));
        bench.outside.reachable.store(false, Ordering::SeqCst);
        bench.hub.cut_all();
        bench.until_still();
        change(&bench, 9);
        bench.outside.reachable.store(true, Ordering::SeqCst);
        failed(&bench, &id);
    }

    #[test]
    fn after_a_response_cut_midway_too() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        bench.until_still();
        change(&bench, 9);
        failed(&bench, &id);
        assert_eq!(bench.hub.log().len(), 2);
    }

    #[test]
    fn after_resume_it_is_fetched_whole() {
        let (bench, id, _) = run(Reply::Hold(MIB));
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        let new = change(&bench, 9);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved"]);
        assert!(bench.read("a").unwrap() == new);
    }

    #[test]
    fn after_retry_too() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        bench.until_still();
        let new = change(&bench, 9);
        failed(&bench, &id);
        bench.retry(&id);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved"]);
        assert!(bench.read("a").unwrap() == new);
    }

    #[test]
    fn a_second_change_after_the_click_fails_it() {
        let (bench, id, _) = run(Reply::Hold(MIB));
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        change(&bench, 9);
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        bench.order(&id, Order::Resume);
        bench.until_still();
        assert_eq!(bench.items(&id), ["waiting"]);
        change(&bench, 10);
        failed(&bench, &id);
    }

    #[test]
    fn a_second_change_after_retry_fails_it_too() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        bench.until_still();
        change(&bench, 9);
        failed(&bench, &id);
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        bench.retry(&id);
        bench.until_still();
        assert_eq!(bench.items(&id), ["waiting"]);
        change(&bench, 10);
        failed(&bench, &id);
    }

    /// Its unit is read all the same.
    #[test]
    fn from_a_time_before_1970_it_fails() {
        let bench = Bench::new();
        bench.host_file("a", &bytes(2 * MIB, 8), "ms-86400000");
        bench.hub.reply("a", [Reply::Cut(MIB)]);
        let id = bench.start(&["a"]);
        bench.until_still();
        change(&bench, 9);
        failed(&bench, &id);
    }

    #[test]
    fn one_409_is_no_change() {
        for then in [None, Some(Reply::WholeCut(usize::MAX))] {
            let (bench, id, old) = run(Reply::Cut(MIB));
            let replies = [Reply::Refuse(409, "FILE_CHANGED")];
            bench.hub.reply("a", replies.into_iter().chain(then));
            bench.until_status_with_time(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved"]);
            assert!(bench.read("a").unwrap() == old);
            assert_eq!(bench.hub.log().len(), 3);
        }
    }

    #[test]
    fn three_409_fail_it_after_resume() {
        let (bench, id, _) = run(Reply::Hold(MIB));
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench
            .hub
            .reply("a", [0; 3].map(|_| Reply::Refuse(409, "FILE_CHANGED")));
        bench.order(&id, Order::Resume);
        failed(&bench, &id);
        assert_eq!(bench.hub.log().len(), 4);
    }

    /// A Pause and a Resume between them do not start the count again.
    #[test]
    fn two_409_then_a_third_after_resume() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        bench.until_still();
        for _ in 0..2 {
            bench.hub.reply("a", [Reply::Refuse(409, "FILE_CHANGED")]);
            bench.advance(Duration::from_secs(5));
            bench.until_still();
        }
        assert_eq!(bench.items(&id), ["waiting"]);
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.hub.reply("a", [Reply::Refuse(409, "FILE_CHANGED")]);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed"]);
        assert_eq!(bench.hub.log().len(), 4);
    }

    /// Bytes that came before the pause are no progress of the first 409.
    #[test]
    fn three_409_after_a_resume_that_kept_more() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        bench.until_still();
        bench.hub.reply("a", [Reply::Hold(MIB / 2)]);
        bench.advance(Duration::from_secs(5));
        bench.until("more bytes", |bench| {
            bench.view(&id).download.written == (MIB + MIB / 2) as u64
        });
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench
            .hub
            .reply("a", [0; 3].map(|_| Reply::Refuse(409, "FILE_CHANGED")));
        bench.order(&id, Order::Resume);
        failed(&bench, &id);
        assert_eq!(bench.hub.log().len(), 5);
    }

    #[test]
    fn three_409_fail_it_after_a_click_too() {
        let (bench, id, _) = run(Reply::Cut(MIB));
        let thrice = || [0; 3].map(|_| Reply::Refuse(409, "FILE_CHANGED"));
        bench.hub.reply("a", thrice());
        failed(&bench, &id);
        assert_eq!(bench.hub.log().len(), 4);
        bench.hub.reply("a", thrice());
        bench.retry(&id);
        failed(&bench, &id);
        assert_eq!(bench.hub.log().len(), 7);
    }
}

// ── AC15 ────────────────────────────────────────────────────────────────────

mod survives_a_kill {
    use super::*;

    const BOTH: [When; 2] = [When::Before, When::After];

    /// Start again after the kill, resume, and end: `name` whole, alone.
    fn whole_once(bench: &mut Bench, id: &str, name: &str, content: &[u8]) {
        bench.until("the kill", is_dead);
        bench.restart();
        assert_eq!(bench.status(id), Status::Interrupted);
        bench.order(id, Order::Resume);
        bench.until_status(id, Status::Ended);
        assert_eq!(bench.partials(), [""; 0]);
        assert_eq!(bench.items(id), ["saved"]);
        assert!(bench.read(name).unwrap() == content);
    }

    fn killed_once(
        length: usize,
        when: When,
        count: usize,
        picks: impl Fn(&Op) -> bool + Send + 'static,
    ) -> Bench {
        let mut bench = Bench::new();
        let content = bytes(length, 11);
        bench.host_file("a.bin", &content, "ms1");
        die_at(&bench.disk, when, count, picks);
        let id = bench.start(&["a.bin"]);
        whole_once(&mut bench, &id, "a.bin", &content);
        assert_eq!(bench.tree(), ["a.bin"]);
        bench
    }

    #[test]
    fn as_the_partial_is_created() {
        for when in BOTH {
            killed_once(KIB, when, 1, |op| matches!(op, Op::Create(_)));
        }
    }

    #[test]
    fn as_bytes_are_written() {
        for when in BOTH {
            killed_once(3 * MIB, when, 2, |op| matches!(op, Op::Write(_)));
        }
    }

    #[test]
    fn as_the_file_becomes_whole() {
        for when in BOTH {
            let bench = killed_once(KIB, when, 1, |op| op.records("kept"));
            if when == When::After {
                // Its last byte was recorded.
                assert_eq!(bench.hub.asked(), [""; 0]);
            }
        }
    }

    #[test]
    fn as_it_takes_a_free_name() {
        for when in BOTH {
            let bench = killed_once(KIB, when, 1, |op| op.takes("a.bin"));
            assert_eq!(bench.hub.asked(), [""; 0]);
        }
        for (when, record) in [(When::Before, "placing"), (When::Before, "saved")] {
            let bench = killed_once(KIB, when, 1, move |op| op.records(record));
            assert_eq!(bench.hub.asked(), [""; 0]);
        }
    }

    #[test]
    fn as_it_takes_a_keep_both_name() {
        for when in BOTH {
            let mut bench = Bench::new();
            bench.host_file("a.bin", b"theirs", "ms1");
            bench.write("a.bin", b"mine");
            die_at(&bench.disk, when, 1, |op| op.takes("a (2).bin"));
            let id = bench.start_counted(&["a.bin"], Some(Answer::KeepBoth));
            whole_once(&mut bench, &id, "a (2).bin", b"theirs");
            assert_eq!(bench.tree(), ["a (2).bin", "a.bin"]);
            assert_eq!(bench.read("a.bin").unwrap(), b"mine");
            assert_eq!(bench.hub.asked(), [""; 0]);
        }
    }

    #[test]
    fn as_an_existing_file_is_replaced() {
        for when in BOTH {
            let mut bench = Bench::new();
            bench.host_file("a.bin", b"theirs", "ms1");
            bench.write("a.bin", b"mine");
            die_at(&bench.disk, when, 1, |op| matches!(op, Op::Replace(_)));
            let id = bench.start_counted(&["a.bin"], Some(Answer::Replace));
            bench.until("the kill", is_dead);
            let there = bench.read("a.bin").unwrap();
            let expected: &[u8] = if when == When::Before {
                b"mine"
            } else {
                b"theirs"
            };
            assert_eq!(there, expected);
            whole_once(&mut bench, &id, "a.bin", b"theirs");
            assert_eq!(bench.tree(), ["a.bin"]);
            assert_eq!(bench.hub.asked(), [""; 0]);
        }
    }

    #[test]
    fn as_a_folder_is_created() {
        for when in BOTH {
            let mut bench = Bench::new();
            bench.host_file("docs/a", b"a", "ms1");
            bench.write("docs", b"a file");
            die_at(&bench.disk, when, 1, |op| matches!(op, Op::CreateFolder(_)));
            let id = bench.start_counted(&["docs/", "docs/a"], Some(Answer::KeepBoth));
            bench.until("the kill", is_dead);
            bench.restart();
            bench.order(&id, Order::Resume);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.tree(), ["docs", "docs (2)/", "docs (2)/a"]);
        }
    }

    /// 40 MiB killed at 30, the clock still: 8 MiB at most come again.
    #[test]
    fn at_least_every_8_mib_is_recorded() {
        let mut bench = Bench::new();
        let content = bytes(1_000_003, 12).repeat(42);
        bench.host_file("a", &content[..40 * MIB], "ms1");
        let mut written = 0;
        bench.disk.hook(move |op, when| {
            if let (Op::Write(count), When::After) = (op, when) {
                written += count;
                if written >= 30 * MIB {
                    return Act::Die;
                }
            }
            Act::Go
        });
        let id = bench.start(&["a"]);
        bench.until("the kill", is_dead);
        bench.restart();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert!(range_start(&bench) >= 22 * MIB, "{:?}", bench.hub.log());
        assert!(bench.read("a").unwrap() == content[..40 * MIB]);
    }

    fn range_start(bench: &Bench) -> usize {
        let range = bench.hub.log()[0].range.clone().unwrap();
        let start = range.strip_prefix("bytes=").unwrap();
        start.strip_suffix('-').unwrap().parse().unwrap()
    }

    /// 100 KiB/s killed after 20.9 s: 2 s at most come again.
    #[test]
    fn at_least_every_2_s_is_recorded() {
        let mut bench = Bench::new();
        let content = bytes(4 * MIB, 13);
        bench.host_file("a", &content, "ms1");
        bench.hub.lock().paced = Some((10 * KIB, bench.disk.written.clone()));
        let outside = bench.outside.clone();
        let mut written = 0;
        bench.disk.hook(move |op, when| {
            if let (Op::Write(count), When::After) = (op, when) {
                written += count;
                let time = (written * 10 / KIB) as u64;
                outside.now.store(time, Ordering::SeqCst);
                if time >= 20_900 {
                    return Act::Die;
                }
            }
            Act::Go
        });
        let id = bench.start(&["a"]);
        bench.until("the kill", is_dead);
        bench.hub.lock().paced = None;
        bench.restart();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert!(range_start(&bench) >= 1890 * KIB, "{:?}", bench.hub.log());
        assert!(bench.read("a").unwrap() == content);
    }

    /// Killed with 1 MiB kept of a file whose second MiB the hub holds back.
    fn killed_at_1_mib() -> (Bench, String) {
        let bench = Bench::new();
        bench.host_file("a.bin", &bytes(2 * MIB, 14), "ms1");
        bench.hub.reply("a.bin", [Reply::Cut(MIB)]);
        let id = bench.start(&["a.bin"]);
        bench.until("1 MiB", |bench| {
            bench.view(&id).download.written == MIB as u64
        });
        bench.until_still();
        bench.kill();
        (bench, id)
    }

    #[test]
    fn the_hosts_file_changed_meanwhile() {
        let (mut bench, id) = killed_at_1_mib();
        let new = bytes(3 * MIB, 15);
        bench.host_file("a.bin", &new, "ms2");
        whole_once(&mut bench, &id, "a.bin", &new);
        assert_eq!(bench.tree(), ["a.bin"]);
    }

    #[test]
    fn as_it_starts_again_from_zero() {
        type Pick = fn(&Op) -> bool;
        let steps: [(Pick, usize); 4] = [
            (|op| op.records("from_zero"), 1),
            (|op| matches!(op, Op::Cut(0)), 1),
            (|op| matches!(op, Op::Write(_)), 1),
            (|op| matches!(op, Op::Write(_)), 3),
        ];
        for (picks, count) in steps {
            for when in BOTH {
                let (mut bench, id) = killed_at_1_mib();
                bench.restart();
                let new = bytes(3 * MIB, 15);
                bench.host_file("a.bin", &new, "ms2");
                die_at(&bench.disk, when, count, picks);
                bench.order(&id, Order::Resume);
                whole_once(&mut bench, &id, "a.bin", &new);
                assert_eq!(bench.tree(), ["a.bin"]);
            }
        }
    }

    #[test]
    fn another_file_at_the_name_is_asked_about() {
        let mut bench = Bench::new();
        bench.host_file("a.bin", b"theirs", "ms1");
        die_at(&bench.disk, When::Before, 1, |op| op.takes("a.bin"));
        let id = bench.start(&["a.bin"]);
        bench.until("the kill", is_dead);
        bench.write("a.bin", b"others");
        bench.restart();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Asking);
        assert_eq!(bench.read("a.bin").unwrap(), b"others");
        assert_eq!(bench.hub.asked(), [""; 0]);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn a_saved_file_moved_since_is_not_fetched_again() {
        let mut bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("b", [Reply::Hold(0)]);
        let id = bench.start(&["a", "b"]);
        bench.until("the first file", |bench| bench.items(&id)[0] == "saved");
        std::fs::rename(bench.dest.join("a"), bench.base.join("moved")).unwrap();
        bench.restart();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved"]);
        assert_eq!(bench.hub.asked(), ["b"]);
        assert_eq!(bench.tree(), ["b"]);
    }

    /// Where the file system has no refusing rename.
    #[test]
    fn between_a_hard_link_and_the_removal() {
        for (when, on_link) in [
            (When::After, true),
            (When::Before, false),
            (When::After, false),
        ] {
            let mut bench = Bench::new();
            bench.host_file("a.bin", b"theirs", "ms1");
            bench.disk.hook(move |op, now| match op {
                Op::TakeName(_) if now == When::Before => {
                    Act::Fail(io::ErrorKind::Unsupported.into())
                }
                Op::Link(_) if on_link && now == when => Act::Die,
                Op::Remove(_) if !on_link && now == when => Act::Die,
                _ => Act::Go,
            });
            let id = bench.start(&["a.bin"]);
            whole_once(&mut bench, &id, "a.bin", b"theirs");
            assert_eq!(bench.tree(), ["a.bin"]);
            assert_eq!(bench.hub.asked(), [""; 0]);
        }
    }

    #[test]
    fn two_downloads_told_to_replace_one_name() {
        let mut bench = Bench::new();
        bench.host_file("a", b"first", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.write("a", b"mine");
        bench.hub.reply("b", [Reply::Hold(0)]);
        let first = bench.start_counted(&["a", "b"], Some(Answer::Replace));
        bench.until("the first's file", |bench| {
            bench.items(&first)[0] == "saved"
        });
        bench.host_file("a", b"second", "ms2");
        die_at(&bench.disk, When::After, 1, |op| {
            matches!(op, Op::Replace(_))
        });
        let second = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the kill", is_dead);
        bench.restart();
        assert_eq!(bench.items(&first), ["saved", "waiting"]);
        bench.order(&first, Order::Resume);
        bench.order(&second, Order::Resume);
        bench.until_status(&first, Status::Ended);
        bench.until_status(&second, Status::Ended);
        assert_eq!(bench.hub.asked(), ["b"]);
        assert_eq!(bench.read("a").unwrap(), b"second");
        assert_eq!(bench.tree(), ["a", "b"]);
    }

    /// A name taken whose record failed: no other download acts on it before
    /// that is recorded.
    #[test]
    fn a_result_not_recorded_comes_before_another_placement() {
        let mut bench = Bench::new();
        bench.host_file("a", b"first", "ms1");
        let refuse = Arc::new(AtomicBool::new(true));
        let refuses = refuse.clone();
        bench.disk.hook(move |op, when| {
            if when == When::Before && op.records("saved") && refuses.load(Ordering::SeqCst) {
                return Act::Fail(denied());
            }
            Act::Go
        });
        let first = bench.start(&["a"]);
        bench.until("the unrecorded result", |bench| {
            bench.read("a").is_some() && bench.engine.lock().under_way == 0
        });
        bench.host_file("a", b"second", "ms2");
        let second = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until_still();
        assert_eq!(bench.read("a").unwrap(), b"first");
        refuse.store(false, Ordering::SeqCst);
        bench.order(&second, Order::Resume);
        bench.until_status(&second, Status::Ended);
        bench.restart();
        assert!(bench.listed(&first).is_none());
        assert_eq!(bench.read("a").unwrap(), b"second");
    }
}

// ── AC16 ────────────────────────────────────────────────────────────────────

mod existing_files {
    use super::*;

    fn with_existing(names: &[&str]) -> Bench {
        let bench = Bench::new();
        for name in names {
            bench.host_file(name, format!("their {name}").as_bytes(), "ms1");
        }
        bench.write(names[0], b"mine");
        bench
    }

    #[test]
    fn replace_holds_the_new_content() {
        let bench = with_existing(&["a.txt"]);
        let id = bench.start_counted(&["a.txt"], Some(Answer::Replace));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a.txt"]);
        assert_eq!(bench.read("a.txt").unwrap(), b"their a.txt");
    }

    /// It changed while the name about to be taken was recorded.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn replace_looks_once_more_after_its_record() {
        let bench = with_existing(&["a"]);
        let target = bench.dest.join("a");
        bench.disk.hook(move |op, when| {
            if when == When::After && op.records("placing") {
                std::fs::write(&target, b"changed meanwhile").unwrap();
            }
            Act::Go
        });
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until_status(&id, Status::Asking);
        assert_eq!(bench.read("a").unwrap(), b"changed meanwhile");
        assert_eq!(bench.partials().len(), 1);
    }

    #[test]
    fn keep_both_takes_the_first_free_number() {
        let bench = with_existing(&["a.txt"]);
        let id = bench.start_counted(&["a.txt"], Some(Answer::KeepBoth));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a (2).txt", "a.txt"]);
        assert_eq!(bench.read("a.txt").unwrap(), b"mine");
        assert_eq!(bench.read("a (2).txt").unwrap(), b"their a.txt");
        assert_eq!(bench.view(&id).items[0].name, "a (2).txt");
    }

    #[test]
    fn keep_both_leaves_the_plans_own_names() {
        let mut bench = with_existing(&["a.txt", "A (2).txt"]);
        bench.set(1, 7);
        let id = bench.start_counted(&["a.txt", "A (2).txt"], Some(Answer::KeepBoth));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["A (2).txt", "a (3).txt", "a.txt"]);
        assert_eq!(bench.read("A (2).txt").unwrap(), b"their A (2).txt");
        assert_eq!(bench.read("a (3).txt").unwrap(), b"their a.txt");
    }

    #[test]
    fn skip_fetches_nothing() {
        let bench = with_existing(&["a.txt", "b.txt"]);
        let id = bench.start_counted(&["a.txt", "b.txt"], Some(Answer::Skip));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["skipped", "saved"]);
        assert_eq!(bench.hub.asked(), ["b.txt"]);
        assert_eq!(bench.read("a.txt").unwrap(), b"mine");
    }

    #[test]
    fn ask_waits_while_the_others_go_on() {
        let bench = with_existing(&["a", "b", "c", "d"]);
        bench.write("b", b"mine");
        bench.write("c", b"mine");
        let id = bench.start_counted(&["a", "b", "c", "d"], None);
        bench.until_status(&id, Status::Asking);
        assert_eq!(bench.items(&id), ["asking", "asking", "asking", "saved"]);
        assert_eq!(bench.hub.asked(), ["d"]);
        let question = bench.view(&id).items[0].question.clone().unwrap();
        assert_eq!((question.size, question.can_replace), (Some(4), true));
        bench.answer(&id, &[0], Answer::Replace);
        bench.answer(&id, &[1], Answer::KeepBoth);
        bench.answer(&id, &[2], Answer::Skip);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved", "skipped", "saved"]);
        assert_eq!(bench.tree(), ["a", "b", "b (2)", "c", "d"]);
        assert_eq!(bench.read("a").unwrap(), b"their a");
        assert_eq!(bench.read("b").unwrap(), b"mine");
        assert_eq!(bench.read("b (2)").unwrap(), b"their b");
        assert_eq!(bench.read("c").unwrap(), b"mine");
    }

    #[test]
    fn a_pause_with_only_an_answer_left_is_paused() {
        let bench = with_existing(&["a"]);
        let id = bench.start_counted(&["a"], None);
        bench.until_status(&id, Status::Asking);
        bench.order(&id, PAUSE);
        bench.until_status(&id, Status::Paused);
        bench.answer(&id, &[0], Answer::Replace);
        std::thread::sleep(Duration::from_millis(30));
        bench.advance(Duration::from_secs(60));
        assert_eq!(bench.status(&id), Status::Paused);
        assert_eq!(bench.read("a").unwrap(), b"mine");
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"their a");
    }

    #[test]
    fn a_late_skip_removes_the_partial() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.hub.reply("a", [Reply::Hold(2)]);
        let id = bench.start(&["a"]);
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        bench.write("a", b"appeared");
        bench.hub.release("a");
        bench.until_status(&id, Status::Asking);
        assert_eq!(bench.partials().len(), 1);
        bench.answer(&id, &[0], Answer::Skip);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a"]);
        assert_eq!(bench.read("a").unwrap(), b"appeared");
    }
}

// ── AC17 ────────────────────────────────────────────────────────────────────

/// A folder's name that leads elsewhere, as a person without rights can make it.
#[cfg(windows)]
pub(crate) fn link_folder(link: &Path, target: &Path) {
    let done = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(done.status.success(), "{done:?}");
}

#[cfg(unix)]
#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
pub(crate) fn link_folder(link: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

mod a_name_of_another_kind {
    use super::*;

    const DOCS: [&str; 3] = ["docs/", "docs/x", "y"];

    /// `docs` is a file here and a folder there.
    fn a_file_for_a_folder() -> Bench {
        let bench = Bench::new();
        bench.host_file("docs/x", b"their x", "ms1");
        bench.host_file("y", b"their y", "ms1");
        bench.write("docs", b"my file");
        bench
    }

    #[test]
    fn keep_both_puts_the_folder_beside_it() {
        let bench = a_file_for_a_folder();
        let id = bench.start_counted(&DOCS, Some(Answer::KeepBoth));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["docs", "docs (2)/", "docs (2)/x", "y"]);
        assert_eq!(bench.read("docs").unwrap(), b"my file");
        assert_eq!(bench.read("docs (2)/x").unwrap(), b"their x");
    }

    #[test]
    fn skip_leaves_out_what_the_folder_holds() {
        let bench = a_file_for_a_folder();
        let id = bench.start_counted(&DOCS, Some(Answer::Skip));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["skipped", "skipped", "saved"]);
        assert_eq!(bench.tree(), ["docs", "y"]);
        assert_eq!(bench.hub.asked(), ["y"]);
    }

    /// What has the name of a folder or a file of the plan, and is neither.
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn others() -> [(Bench, &'static [&'static str]); 2] {
        let folder = Bench::new();
        folder.host_file("y", b"their y", "ms1");
        std::fs::create_dir(folder.dest.join("y")).unwrap();
        let junction = Bench::new();
        junction.host_file("docs/x", b"their x", "ms1");
        let outside = junction.base.join("outside");
        std::fs::create_dir(&outside).unwrap();
        link_folder(&junction.dest.join("docs"), &outside);
        [(folder, &["y"]), (junction, &DOCS[..2])]
    }

    #[test]
    fn skip_leaves_out_a_file_for_a_folder_and_a_folder_for_a_junction() {
        for (bench, paths) in others() {
            let before = bench.tree();
            let id = bench.start_counted(paths, Some(Answer::Skip));
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), vec!["skipped"; paths.len()]);
            assert_eq!(bench.tree(), before);
            assert_eq!(bench.hub.log(), []);
        }
    }

    #[test]
    fn replace_is_not_offered_for_a_folder_or_a_junction() {
        for (bench, paths) in others() {
            let id = bench.start_counted(paths, Some(Answer::Replace));
            bench.until_status(&id, Status::Asking);
            let question = bench.view(&id).items[0].question.clone().unwrap();
            assert_eq!((question.size, question.can_replace), (None, false));
        }
    }

    #[test]
    fn replace_asks_and_does_not_offer_itself() {
        let bench = a_file_for_a_folder();
        let id = bench.start_counted(&DOCS, Some(Answer::Replace));
        bench.until_status(&id, Status::Asking);
        let question = bench.view(&id).items[0].question.clone().unwrap();
        assert_eq!((question.size, question.can_replace), (None, false));
        bench.answer(&id, &[0], Answer::Replace);
        bench.until_still();
        assert_eq!(bench.items(&id), ["asking", "waiting", "saved"]);
        assert_eq!(bench.tree(), ["docs", "y"]);
        assert_eq!(bench.read("docs").unwrap(), b"my file");
        bench.answer(&id, &[0], Answer::KeepBoth);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["docs", "docs (2)/", "docs (2)/x", "y"]);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn nothing_is_written_through_a_junction() {
        let outside = |bench: &Bench| bench.base.join("outside");
        for answer in [Some(Answer::Replace), None, Some(Answer::KeepBoth)] {
            let bench = Bench::new();
            bench.host_file("docs/x", b"their x", "ms1");
            std::fs::create_dir(outside(&bench)).unwrap();
            link_folder(&bench.dest.join("docs"), &outside(&bench));
            let id = bench.start_counted(&DOCS[..2], answer);
            if answer != Some(Answer::KeepBoth) {
                bench.until_status(&id, Status::Asking);
                bench.answer(&id, &[0], Answer::KeepBoth);
            }
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.read("docs (2)/x").unwrap(), b"their x");
            assert_eq!(std::fs::read_dir(outside(&bench)).unwrap().count(), 0);
        }
    }

    /// A folder replaced after the hub's answer, before the partial is written to.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn nor_through_one_that_came_while_the_hub_answered() {
        for kept in [false, true] {
            let bench = Bench::new();
            bench.host_file("docs/x", &bytes(200 * KIB, 16), "ms1");
            if kept {
                bench.hub.reply("docs/x", [Reply::Cut(10 * KIB)]);
            }
            let change = if kept { "from_zero" } else { "partial" };
            let answered = Arc::new(AtomicBool::new(!kept));
            let now = answered.clone();
            let step = Stopped::at(&bench.disk, When::Before, move |op| {
                now.load(Ordering::SeqCst) && op.records(change)
            });
            let id = bench.start(&["docs/", "docs/x"]);
            if kept {
                bench.until_still();
                answered.store(true, Ordering::SeqCst);
                bench.advance(Duration::from_secs(5));
            }
            step.arrived();
            let docs = bench.dest.join("docs");
            let moved = bench.base.join("moved");
            std::fs::rename(&docs, &moved).unwrap();
            link_folder(&docs, &moved);
            step.go();
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "failed"]);
            // Refused by the engine, not by the system.
            let why = bench.view(&id).items[1].reason.clone();
            assert_eq!(
                why.as_deref(),
                Some("Its folder is now a link, which Lasterm does not follow")
            );
            let lengths: Vec<u64> = std::fs::read_dir(&moved)
                .unwrap()
                .map(|entry| entry.unwrap().metadata().unwrap().len())
                .collect();
            assert_eq!(lengths, if kept { vec![10 * KIB as u64] } else { vec![] });
        }
    }

    /// The folder the app created becomes a junction while its file comes.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn nor_through_one_that_took_the_place_of_a_folder() {
        for before_the_file in [true, false] {
            let bench = Bench::new();
            bench.host_file("docs/x", &bytes(200 * KIB, 16), "ms1");
            bench.hub.reply("docs/x", [Reply::Cut(100 * KIB)]);
            let id = bench.start(&["docs/", "docs/x"]);
            bench.until_still();
            let docs = bench.dest.join("docs");
            let moved = bench.base.join("moved");
            if before_the_file {
                std::fs::rename(&docs, &moved).unwrap();
                link_folder(&docs, &moved);
                bench.advance(Duration::from_secs(5));
            } else {
                // Between its last byte and its name.
                let whole = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
                bench.advance(Duration::from_secs(5));
                whole.arrived();
                let partial = std::fs::read_dir(&docs).unwrap().next().unwrap().unwrap();
                std::fs::create_dir(&moved).unwrap();
                std::fs::rename(partial.path(), moved.join(partial.file_name())).unwrap();
                std::fs::remove_dir(&docs).unwrap();
                link_folder(&docs, &moved);
                whole.go();
            }
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "failed"]);
            let reason = bench.view(&id).items[1].reason.clone().unwrap();
            assert_eq!(
                reason,
                "Its folder is now a link, which Lasterm does not follow"
            );
            let there: Vec<_> = std::fs::read_dir(&moved)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            assert_eq!(there.len(), 1, "the partial moved, and only it: {there:?}");
            let length = std::fs::read(moved.join(&there[0])).unwrap().len();
            assert_eq!(length, if before_the_file { 100 } else { 200 } * KIB);
        }
    }

    #[test]
    fn replace_for_all_replaces_the_file_alone() {
        let bench = a_file_for_a_folder();
        bench.write("y", b"mine");
        let id = bench.start_counted(&DOCS, None);
        bench.until_status(&id, Status::Asking);
        bench.answer(&id, &[0, 2], Answer::Replace);
        bench.until("the file", |bench| bench.items(&id)[2] == "saved");
        assert_eq!(bench.items(&id), ["asking", "waiting", "saved"]);
        assert_eq!(bench.read("y").unwrap(), b"their y");
        assert_eq!(bench.read("docs").unwrap(), b"my file");
    }

    #[test]
    fn an_answer_covers_the_questions_it_was_shown() {
        let bench = Bench::new();
        for name in ["a", "b"] {
            bench.host_file(name, format!("their {name}").as_bytes(), "ms1");
        }
        bench.write("a", b"mine");
        bench.hub.reply("b", [Reply::Hold(1)]);
        let id = bench.start_counted(&["a", "b"], None);
        bench.until("the other's request", |bench| bench.hub.open() == ["b"]);
        let shown = bench.questions(&id, &[0]);
        // `b` is asked about too, after the page showed its question.
        bench.write("b", b"appeared");
        bench.hub.release("b");
        bench.until_status(&id, Status::Asking);
        // And `a` is no longer the file that was shown.
        let mut late = shown.clone();
        late.push(Asked {
            item: 1,
            question: shown[0].question,
        });
        bench.order(
            &id,
            Order::Answer {
                questions: late,
                answer: Answer::Replace,
            },
        );
        bench.until("the first", |bench| bench.items(&id)[0] == "saved");
        assert_eq!(bench.items(&id), ["saved", "asking"]);
        assert_eq!(bench.read("b").unwrap(), b"appeared");
    }

    #[test]
    fn an_answer_does_not_cover_the_same_items_next_question() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.write("a", b"mine");
        let id = bench.start_counted(&["a"], None);
        bench.until_status(&id, Status::Asking);
        let shown = bench.questions(&id, &[0]);
        bench.write("a", b"another one");
        bench.answer(&id, &[0], Answer::Replace);
        bench.until_status(&id, Status::Asking);
        bench.until("a new question", |bench| {
            bench.view(&id).items[0].question.as_ref().unwrap().number != shown[0].question
        });
        bench.order(
            &id,
            Order::Answer {
                questions: shown,
                answer: Answer::Replace,
            },
        );
        bench.until_still();
        assert_eq!(bench.items(&id), ["asking"]);
        assert_eq!(bench.read("a").unwrap(), b"another one");
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn keep_both_puts_a_file_beside_a_folder() {
        let bench = Bench::new();
        bench.host_file("y.txt", b"their y", "ms1");
        std::fs::create_dir(bench.dest.join("y.txt")).unwrap();
        let id = bench.start_counted(&["y.txt"], Some(Answer::KeepBoth));
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["y (2).txt", "y.txt/"]);
        assert_eq!(bench.read("y (2).txt").unwrap(), b"their y");
    }
}

// ── AC18 ────────────────────────────────────────────────────────────────────

mod retry_and_cancel {
    use super::*;

    #[test]
    fn a_failed_folder_and_what_it_holds() {
        for asked in [0, 1] {
            let bench = Bench::new();
            bench.host_file("docs/x", b"x", "ms1");
            bench.disk.hook(|op, when| match op {
                Op::CreateFolder(_) if when == When::Before => Act::Fail(denied()),
                _ => Act::Go,
            });
            let id = bench.start(&["docs/", "docs/x"]);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["failed", "failed"]);
            bench.disk.hook(|_, _| Act::Go);
            let items = Some(vec![asked]);
            bench.order(&id, Order::Retry { items });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "saved"]);
            assert_eq!(bench.tree(), ["docs/", "docs/x"]);
        }
    }

    #[test]
    fn a_saved_file_is_not_asked_again() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("b", [Reply::Refuse(403, "PATH_FORBIDDEN")]);
        let id = bench.start(&["a", "b"]);
        bench.until_status(&id, Status::Ended);
        let failed = bench.view(&id).items[1].clone();
        assert_eq!(failed.reason.as_deref(), Some("said PATH_FORBIDDEN"));
        assert_eq!(failed.code.as_deref(), Some("PATH_FORBIDDEN"));
        bench.hub.forget();
        bench.retry(&id);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.hub.asked(), ["b"]);
        assert_eq!(bench.items(&id), ["saved", "saved"]);
    }

    #[test]
    fn a_failed_placement_asks_the_hub_for_nothing() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.disk.hook(|op, when| match op {
            Op::TakeName(_) if when == When::Before => Act::Fail(denied()),
            _ => Act::Go,
        });
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed"]);
        let partial = bench.partials()[0].clone();
        let reason = bench.view(&id).items[0].reason.clone().unwrap();
        assert!(reason.contains(&partial), "{reason}");
        bench.disk.hook(|_, _| Act::Go);
        bench.hub.forget();
        bench.retry(&id);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.hub.asked(), [""; 0]);
        assert_eq!(bench.tree(), ["a"]);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    #[test]
    fn one_cancelled_leaves_the_others_and_its_own_retry_fetches_it() {
        let bench = Bench::new();
        for name in ["a", "b", "c"] {
            bench.host_file(name, name.as_bytes(), "ms1");
        }
        bench.hub.reply("a", [Reply::Hold(0)]);
        let id = bench.start(&["a", "b", "c"]);
        // Its own partial is there once its answer was taken in.
        bench.until("its partial", |bench| {
            bench.view(&id).items[0].total.is_some()
        });
        bench.order(
            &id,
            Order::Cancel {
                items: Some(vec![0]),
            },
        );
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["cancelled", "saved", "saved"]);
        // The last of the others may end it before the partial is removed.
        bench.until("its partial gone", |bench| bench.tree() == ["b", "c"]);
        let items = Some(vec![0]);
        bench.order(&id, Order::Retry { items });
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved", "saved"]);
        assert_eq!(bench.tree(), ["a", "b", "c"]);
        assert_eq!(bench.hub.asked().len(), 4);
    }

    /// "Retry 1 failed" on their folder or on everything, "Retry" on the failed file.
    #[test]
    fn a_wider_retry_leaves_the_cancelled_file_alone() {
        for items in [Some(vec![0]), None, Some(vec![1])] {
            let bench = Bench::new();
            for name in ["docs/x", "docs/y"] {
                bench.host_file(name, b"it", "ms1");
            }
            bench
                .hub
                .reply("docs/x", [Reply::Refuse(403, "PATH_FORBIDDEN")]);
            bench.hub.reply("docs/y", [Reply::Hold(0)]);
            let id = bench.start(&["docs/", "docs/x", "docs/y"]);
            // Its request too: cancelled before it, the held answer would wait for its retry.
            bench.until("its failure, and the other's request", |bench| {
                bench.items(&id)[1] == "failed" && bench.hub.open() == ["docs/y"]
            });
            let stopped = Some(vec![2]);
            bench.order(&id, Order::Cancel { items: stopped });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "failed", "cancelled"]);
            bench.order(&id, Order::Retry { items });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "saved", "cancelled"]);
            // Nothing failed any more: its folder's retry still leaves it.
            let folder = Some(vec![0]);
            bench.order(&id, Order::Retry { items: folder });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "saved", "cancelled"]);
            let itself = Some(vec![2]);
            bench.order(&id, Order::Retry { items: itself });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "saved", "saved"]);
        }
    }

    /// Folders without files: each cancelled one goes again when it is named,
    /// with every folder it is in.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn a_cancelled_folder_goes_again_by_its_own_retry() {
        let bench = Bench::new();
        bench.write("a", b"my file");
        let id = bench.start(&["a/", "a/b/", "a/b/c/", "a/d/"]);
        bench.until_status(&id, Status::Asking);
        bench.cancel(&id);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["cancelled"; 4]);
        std::fs::remove_file(bench.dest.join("a")).unwrap();
        bench.retry(&id);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["cancelled"; 4]);
        let items = Some(vec![2]);
        bench.order(&id, Order::Retry { items });
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved", "saved", "cancelled"]);
        assert_eq!(bench.tree(), ["a/", "a/b/", "a/b/c/"]);
    }

    /// Their folder was cancelled, then could not be created: the retry of one
    /// file, of the folder or of what the page counts takes the folder again,
    /// and leaves the other file.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn a_folder_that_goes_again_leaves_its_cancelled_file() {
        for items in [Some(vec![0]), Some(vec![0, 1]), None] {
            let bench = Bench::new();
            for name in ["docs/x", "docs/y"] {
                bench.host_file(name, b"it", "ms1");
            }
            bench.write("docs", b"my file");
            let id = bench.start(&["docs/", "docs/x", "docs/y"]);
            bench.until_status(&id, Status::Asking);
            bench.cancel(&id);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["cancelled", "cancelled", "cancelled"]);
            let one = Some(vec![1]);
            bench.order(&id, Order::Retry { items: one });
            bench.until_status(&id, Status::Asking);
            assert_eq!(bench.items(&id), ["asking", "waiting", "cancelled"]);
            bench.disk.hook(|op, when| match op {
                Op::CreateFolder(_) if when == When::Before => Act::Fail(denied()),
                _ => Act::Go,
            });
            bench.answer(&id, &[0], Answer::KeepBoth);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["failed", "failed", "cancelled"]);
            bench.disk.hook(|_, _| Act::Go);
            std::fs::remove_file(bench.dest.join("docs")).unwrap();
            bench.order(&id, Order::Retry { items });
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved", "saved", "cancelled"]);
        }
    }

    /// Cancel, then Retry, before the first run is over: what it still had to
    /// record is not taken for the new one's.
    #[test]
    fn retried_at_once_it_starts_from_zero() {
        let bench = Bench::new();
        let content = bytes(MIB, 21);
        bench.host_file("a", &content, "ms1");
        let last_byte = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
        let id = bench.start(&["a"]);
        last_byte.arrived();
        bench.order(&id, Order::Cancel { items: None });
        let items = Some(vec![0]);
        bench.order(&id, Order::Retry { items });
        last_byte.go();
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved"]);
        assert_eq!(bench.tree(), ["a"]);
        assert!(bench.read("a").unwrap() == content);
        let ranges: Vec<_> = bench.hub.log().into_iter().map(|it| it.range).collect();
        assert_eq!(ranges, [None, None]);
    }

    #[test]
    fn killed_around_the_removal_it_stays_cancelled() {
        for when in [When::Before, When::After] {
            let mut bench = Bench::new();
            bench.host_file("a", &bytes(MIB, 17), "ms1");
            bench.host_file("b", &bytes(KIB, 24), "ms1");
            bench.hub.always(Some(Reply::Hold(100)));
            let id = bench.start(&["a", "b"]);
            bench.until("its partial", |bench| {
                bench.view(&id).items[0].written == 100
            });
            die_at(&bench.disk, when, 1, Op::removes_a_partial);
            let _ = bench.engine.order(
                &id,
                Order::Cancel {
                    items: Some(vec![0]),
                },
            );
            bench.until("the kill", is_dead);
            bench.hub.always(None);
            bench.restart();
            assert_eq!(bench.items(&id)[0], "cancelled");
            bench.order(&id, Order::Resume);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["cancelled", "saved"]);
            assert_eq!(bench.tree(), ["b"]);
            assert_eq!(bench.hub.asked(), ["b"]);
        }
    }
}

mod an_order_is_recorded_before_it_removes {
    use super::*;

    const BOTH: [When; 2] = [When::Before, When::After];

    fn killed_as_it_removes(bench: &mut Bench, when: When, order: impl Fn(&Bench)) {
        assert_eq!(bench.partials().len(), 1);
        die_at(&bench.disk, when, 1, Op::removes_a_partial);
        order(bench);
        bench.until("the kill", is_dead);
        bench.restart();
        assert_eq!(bench.partials(), [""; 0]);
    }

    #[test]
    fn a_late_skip() {
        for when in BOTH {
            let mut bench = Bench::new();
            bench.host_file("a", b"theirs", "ms1");
            bench.hub.reply("a", [Reply::Hold(2)]);
            let id = bench.start(&["a"]);
            bench.until("the request", |bench| bench.hub.open() == ["a"]);
            bench.write("a", b"appeared");
            bench.hub.release("a");
            bench.until_status(&id, Status::Asking);
            killed_as_it_removes(&mut bench, when, |bench| {
                bench.answer(&id, &[0], Answer::Skip);
            });
            assert!(bench.listed(&id).is_none());
            assert_eq!(bench.read("a").unwrap(), b"appeared");
        }
    }

    #[test]
    fn a_discard() {
        for when in BOTH {
            let mut bench = Bench::new();
            bench.host_file("a", &bytes(MIB, 22), "ms1");
            bench.hub.reply("a", [Reply::Hold(100 * KIB)]);
            let id = bench.start(&["a"]);
            bench.until("some bytes", |bench| bench.view(&id).items[0].written > 0);
            bench.order(&id, NOW);
            bench.until_status(&id, Status::Paused);
            killed_as_it_removes(&mut bench, when, |bench| {
                bench.order(&id, Order::Discard);
            });
            assert!(bench.listed(&id).is_none());
        }
    }
}

// ── AC20 ────────────────────────────────────────────────────────────────────

mod comes_back_interrupted {
    use super::*;

    #[test]
    fn in_progress_it_sends_nothing_before_resume() {
        let mut bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.hub.reply("a", [Reply::Hold(0)]);
        let id = bench.start(&["a"]);
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        bench.restart();
        bench.advance(Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(30));
        let view = bench.view(&id).download;
        assert_eq!(view.status, Status::Interrupted);
        assert_eq!(view.interruption, Some(Interruption::Closed));
        assert_eq!(bench.hub.log(), []);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a"]);
    }

    #[test]
    fn ended_it_is_gone() {
        let mut bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.record_files().len(), 1);
        bench.restart();
        assert!(bench.listed(&id).is_none());
        assert_eq!(bench.record_files().len(), 0);
        assert_eq!(bench.tree(), ["a"]);
    }

    fn failed_placement() -> (Bench, String) {
        let mut bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.disk.hook(|op, when| match op {
            Op::TakeName(_) if when == When::Before => Act::Fail(denied()),
            _ => Act::Go,
        });
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        bench.outside.reachable.store(false, Ordering::SeqCst);
        bench.restart();
        let view = bench.view(&id);
        assert_eq!(view.download.interruption, Some(Interruption::NotPlaced));
        assert_eq!(view.items[0].state, "failed");
        assert!(view.download.holds_partial && !view.download.to_fetch);
        assert_eq!(bench.read(&bench.partials()[0]).unwrap(), b"theirs");
        (bench, id)
    }

    #[test]
    fn with_a_failed_placement_resume_places_it_without_the_hub() {
        let (bench, id) = failed_placement();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a"]);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    /// The record cut short as Retry was written.
    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn cut_short_as_retry_was_recorded_it_keeps_its_partial() {
        let mut bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.disk.hook(|op, when| match op {
            Op::TakeName(_) if when == When::Before => Act::Fail(denied()),
            _ => Act::Go,
        });
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        let record = bench.record_files()[0].clone();
        let before = std::fs::read_to_string(&record).unwrap().len();
        bench.retry(&id);
        bench.until_status(&id, Status::Ended);
        let after = std::fs::read_to_string(&record).unwrap();
        bench.kill();
        // Midway through the line of Retry.
        std::fs::write(&record, &after[..before + 12]).unwrap();
        bench.outside.reachable.store(false, Ordering::SeqCst);
        bench.restart();
        assert_eq!(
            bench.view(&id).download.interruption,
            Some(Interruption::NotPlaced)
        );
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    /// Quit and resume later, as a file takes its name: the app ends once that
    /// is recorded, or before.
    #[test]
    fn a_file_being_placed_is_not_fetched_again() {
        let both = [When::Before, When::After];
        for (when, recorded) in both.into_iter().flat_map(|it| [(it, true), (it, false)]) {
            let mut bench = Bench::new();
            bench.set(1, 7);
            bench.host_file("a", b"a", "ms1");
            bench.host_file("b", b"b", "ms1");
            let placed = Stopped::at(&bench.disk, when, |op| op.takes("a"));
            let id = bench.start(&["a", "b"]);
            placed.arrived();
            bench.engine.interrupt_all();
            bench.disk.dead.store(!recorded, Ordering::SeqCst);
            placed.go();
            bench.until_still();
            assert_eq!(bench.hub.asked(), ["a"]);
            bench.restart();
            assert_eq!(bench.status(&id), Status::Interrupted);
            if recorded {
                assert_eq!(bench.items(&id), ["saved", "waiting"]);
                assert_eq!(bench.tree(), ["a"]);
            }
            bench.hub.forget();
            bench.order(&id, Order::Resume);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.hub.asked(), ["b"]);
            assert_eq!(bench.items(&id), ["saved", "saved"]);
            assert_eq!(bench.tree(), ["a", "b"]);
        }
    }

    #[test]
    fn an_order_the_disk_had_no_room_for_leaves_no_part() {
        let (mut bench, id) = failed_placement();
        bench.disk.fills_up.store(true, Ordering::SeqCst);
        let refusal = bench.engine.order(&id, Order::Resume).unwrap_err();
        assert!(refusal.starts_with("NOT_RECORDED: "), "{refusal}");
        bench.kill();
        bench.restart();
        assert_eq!(bench.items(&id), ["failed"]);
        assert_eq!(
            bench.view(&id).download.interruption,
            Some(Interruption::NotPlaced)
        );
    }

    #[test]
    fn dismissed_its_partial_goes_too() {
        let (bench, id) = failed_placement();
        bench.order(&id, Order::Dismiss);
        assert!(bench.listed(&id).is_none());
        assert_eq!(bench.tree(), [""; 0]);
        assert_eq!(bench.record_files().len(), 0);
    }
}

// ── AC21 ────────────────────────────────────────────────────────────────────

mod unfinished_downloads_expire {
    use super::*;

    /// One file saved, one with a partial; paused.
    fn paused() -> (Bench, String) {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", &bytes(MIB, 18), "ms1");
        bench.hub.reply("b", [Reply::Hold(100 * KIB)]);
        let id = bench.start(&["a", "b"]);
        bench.until("both", |bench| {
            bench.items(&id)[0] == "saved" && bench.view(&id).items[1].written > 0
        });
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        (bench, id)
    }

    fn interrupted() -> (Bench, String) {
        let (mut bench, id) = paused();
        bench.hub.reply("b", [Reply::Hold(0)]);
        bench.order(&id, Order::Resume);
        bench.until("the request", |bench| bench.hub.open() == ["b"]);
        bench.restart();
        assert_eq!(bench.status(&id), Status::Interrupted);
        (bench, id)
    }

    fn days(count: u64) -> Duration {
        Duration::from_millis(count * DAY)
    }

    fn there(bench: &Bench, id: &str) {
        assert!(bench.listed(id).is_some());
        assert_eq!(bench.tree().len(), 2);
        assert_eq!(bench.record_files().len(), 1);
    }

    fn gone(bench: &Bench, id: &str) {
        assert!(bench.listed(id).is_none());
        assert_eq!(bench.tree(), ["a"]);
        assert_eq!(bench.record_files().len(), 0);
    }

    /// Started again on the third day, which moves no date.
    #[test]
    fn eight_days_after_their_last_byte_or_order() {
        for (mut bench, id) in [paused(), interrupted()] {
            bench.set(2, 7);
            bench.advance(days(3));
            bench.restart();
            bench.set(2, 7);
            bench.advance(days(3));
            there(&bench, &id);
            bench.advance(days(2));
            gone(&bench, &id);
        }
    }

    #[test]
    fn an_order_moves_the_date() {
        let (mut bench, id) = paused();
        bench.set(2, 7);
        bench.advance(days(6));
        bench.retry(&id);
        bench.advance(days(6));
        there(&bench, &id);
        bench.advance(days(2));
        gone(&bench, &id);
    }

    #[test]
    fn resumed_as_its_days_are_looked_at_it_stays() {
        let (mut bench, id) = paused();
        bench.set(2, 7);
        let look = Stopped::at(&bench.disk, When::Before, |op| *op == Op::IsFolder);
        std::thread::scope(|scope| {
            scope.spawn(|| bench.advance(days(8)));
            look.arrived();
            bench.order(&id, Order::Resume);
            look.go();
        });
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["saved", "saved"]);
    }

    /// Wrong implementation: discard by the days read before the folder was looked at.
    #[test]
    fn kept_longer_as_its_days_are_looked_at_it_stays() {
        for longer in [0, 30] {
            for (mut bench, id) in [paused(), interrupted()] {
                bench.set(2, 7);
                let look = Stopped::at(&bench.disk, When::Before, |op| *op == Op::IsFolder);
                std::thread::scope(|scope| {
                    scope.spawn(|| bench.advance(days(8)));
                    look.arrived();
                    bench.engine.set_settings(2, longer);
                    look.go();
                });
                there(&bench, &id);
            }
        }
    }

    #[test]
    fn zero_keeps_them() {
        for (mut bench, id) in [paused(), interrupted()] {
            bench.set(2, 0);
            bench.advance(days(400));
            there(&bench, &id);
        }
    }

    #[test]
    fn nothing_goes_before_the_setting_is_known() {
        let (mut bench, id) = paused();
        bench.advance(days(8));
        there(&bench, &id);
        bench.restart();
        bench.advance(days(8));
        there(&bench, &id);
        // Closed past the date: gone once the setting is read.
        bench.set(2, 7);
        bench.engine.tick();
        gone(&bench, &id);
    }

    /// Interrupted while the app runs, never read back from its record.
    #[test]
    fn the_app_never_started_again() {
        let (mut bench, id) = paused();
        bench.disk.missing.store(true, Ordering::SeqCst);
        bench.engine.order(&id, Order::Resume).unwrap_err();
        bench.disk.missing.store(false, Ordering::SeqCst);
        assert_eq!(bench.status(&id), Status::Interrupted);
        bench.set(2, 7);
        bench.advance(days(6));
        there(&bench, &id);
        bench.advance(days(2));
        gone(&bench, &id);
    }

    #[test]
    fn a_folder_that_cannot_be_reached_keeps_them() {
        let (mut bench, id) = paused();
        bench.set(2, 7);
        bench.disk.missing.store(true, Ordering::SeqCst);
        bench.advance(days(8));
        there(&bench, &id);
        bench.disk.missing.store(false, Ordering::SeqCst);
        bench.advance(days(1));
        gone(&bench, &id);
    }
}

// ── AC22 ────────────────────────────────────────────────────────────────────

mod resume_needs_its_folder {
    use super::*;

    fn paused() -> (Bench, String) {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.always(Some(Reply::Hold(0)));
        let id = bench.start(&["a", "b"]);
        bench.until("both", |bench| bench.hub.open().len() == 2);
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.hub.always(None);
        bench.hub.forget();
        (bench, id)
    }

    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn refused(bench: &Bench, id: &str) {
        std::fs::remove_dir_all(&bench.dest).unwrap();
        let refusal = bench.engine.order(id, Order::Resume).unwrap_err();
        assert_eq!(
            refusal,
            "FOLDER_MISSING: The destination folder is not there"
        );
        bench.advance(Duration::from_secs(60));
        let view = bench.view(id).download;
        assert_eq!(view.interruption, Some(Interruption::FolderMissing));
        assert!(!bench.dest.exists());
        assert_eq!(bench.record_files().len(), 1);
        assert_eq!(bench.hub.log(), []);
        // There again, it goes on.
        std::fs::create_dir(&bench.dest).unwrap();
        bench.order(id, Order::Resume);
        bench.until_status(id, Status::Ended);
        assert_eq!(bench.tree(), ["a", "b"]);
    }

    #[test]
    fn missing_at_resume_after_a_restart() {
        let (mut bench, id) = paused();
        bench.restart();
        refused(&bench, &id);
    }

    #[test]
    fn missing_at_resume_in_the_same_run() {
        let (bench, id) = paused();
        refused(&bench, &id);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn missing_at_the_start() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        std::fs::remove_dir_all(&bench.dest).unwrap();
        let id = bench.start(&["a"]);
        bench.advance(Duration::from_secs(60));
        let view = bench.view(&id).download;
        assert_eq!(view.interruption, Some(Interruption::FolderMissing));
        assert!(!bench.dest.exists());
        assert_eq!(bench.record_files().len(), 1);
        assert_eq!(bench.hub.log(), []);
    }

    /// The folder is back before the last file is placed: it waits all the same.
    #[test]
    fn a_whole_file_waits_for_resume_too() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.host_file("b", b"b", "ms1");
        bench.hub.reply("b", [Reply::Hold(0)]);
        let whole = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
        let id = bench.start(&["a", "b"]);
        whole.arrived();
        bench.until("the second", |bench| bench.hub.open() == ["b"]);
        bench.disk.missing.store(true, Ordering::SeqCst);
        bench.hub.release("b");
        bench.until_status(&id, Status::Interrupted);
        bench.disk.missing.store(false, Ordering::SeqCst);
        whole.go();
        bench.until_still();
        assert_eq!(bench.items(&id), ["waiting", "waiting"]);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a", "b"]);
    }

    #[test]
    fn a_folder_waits_for_resume_too() {
        let bench = Bench::new();
        let looks = AtomicU64::new(0);
        // The first look is the start's, the second the folder's own.
        let step = Stopped::at(&bench.disk, When::Before, move |op| {
            *op == Op::IsFolder && looks.fetch_add(1, Ordering::SeqCst) == 1
        });
        let id = bench.start(&["docs/"]);
        step.arrived();
        bench.engine.interrupt_all();
        step.go();
        bench.until_still();
        assert_eq!(bench.status(&id), Status::Interrupted);
        assert_eq!(bench.tree(), [""; 0]);
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["docs/"]);
    }

    #[test]
    fn gone_as_a_file_is_placed() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        let long = bytes(2 * MIB, 19);
        bench.host_file("b", &long, "ms1");
        bench.host_file("c", b"c", "ms1");
        bench.hub.reply("a", [Reply::Hold(0)]);
        bench.hub.reply("b", [Reply::Hold(MIB)]);
        let id = bench.start(&["a", "b", "c"]);
        bench.until("1 MiB of the second", |bench| {
            bench.view(&id).items[1].written == MIB as u64
        });
        bench.disk.missing.store(true, Ordering::SeqCst);
        bench.hub.release("a");
        bench.until_status(&id, Status::Interrupted);
        bench.until_still();
        let view = bench.view(&id);
        assert_eq!(
            view.download.interruption,
            Some(Interruption::FolderMissing)
        );
        assert_eq!(bench.items(&id), ["waiting", "waiting", "waiting"]);
        assert_eq!(view.items[1].written, MIB as u64);
        bench.disk.missing.store(false, Ordering::SeqCst);
        bench.advance(Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(bench.hub.log().len(), 2);
        bench.hub.forget();
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        // The first was whole.
        let mut asked = bench.hub.asked();
        asked.sort();
        assert_eq!(asked, ["b", "c"]);
        assert_eq!(bench.tree(), ["a", "b", "c"]);
        assert!(bench.read("b").unwrap() == long);
    }
}

// ── AC23 ────────────────────────────────────────────────────────────────────

mod removes_later_what_it_could_not {
    use super::*;

    fn held(op: &Op) -> Act {
        if op.removes_a_partial() {
            Act::Fail(denied())
        } else {
            Act::Go
        }
    }

    fn after(order: Order) {
        let mut bench = Bench::new();
        bench.host_file("a", &bytes(MIB, 20), "ms1");
        bench.hub.reply("a", [Reply::Hold(100 * KIB)]);
        let id = bench.start(&["a"]);
        bench.until("some bytes", |bench| bench.view(&id).items[0].written > 0);
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.engine.tick();
        let partials = bench.partials();
        bench.disk.hook(|op, when| {
            if when == When::Before {
                held(op)
            } else {
                Act::Go
            }
        });
        bench.order(&id, order);
        bench.engine.tick();
        assert!(bench.updates.lock().unwrap().last().unwrap().notices);
        let notices = bench.engine.take_notices();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].partials, partials);
        assert_eq!(bench.engine.take_notices(), []);
        // Still held at the next start: still there, not named again.
        bench.restart_with(held);
        assert_eq!(bench.partials(), partials);
        assert_eq!(bench.engine.take_notices(), []);
        assert!(bench.listed(&id).is_none());
        bench.restart();
        assert_eq!(bench.tree(), [""; 0]);
        assert_eq!(bench.record_files().len(), 0);
    }

    #[test]
    fn after_discard() {
        after(Order::Discard);
    }

    #[test]
    fn after_the_last_file_is_cancelled() {
        after(Order::Cancel { items: None });
    }
}

// ── AC25 ────────────────────────────────────────────────────────────────────

mod a_new_page_gets_the_state {
    use super::*;

    #[test]
    fn a_running_download_with_its_items_and_terminal() {
        let bench = Bench::new();
        bench.host_file("docs/a", b"four", "ms1");
        bench.hub.reply("docs/a", [Reply::Hold(1)]);
        let id = bench.start(&["docs/", "docs/a"]);
        bench.until("a byte", |bench| bench.view(&id).items[1].written == 1);
        let whole = serde_json::to_value(bench.engine.whole()).unwrap();
        let download = &whole["downloads"][0];
        assert_eq!(download["id"], id.as_str());
        assert_eq!(download["terminal"], "01TERMINAL");
        assert_eq!(download["status"], "running");
        assert_eq!(download["items"][0]["state"], "saved");
        assert_eq!(download["items"][0]["kind"], "directory");
        assert_eq!(download["items"][1]["state"], "under_way");
        assert_eq!(download["items"][1]["written"], 1);
        assert_eq!(download["items"][1]["total"], 4);
        // What changes next is told as newer than this state.
        let rev = whole["rev"].as_u64().unwrap();
        bench.hub.release("docs/a");
        bench.until_status(&id, Status::Ended);
        bench.engine.tick();
        let updates = bench.updates.lock().unwrap();
        let last = updates.last().unwrap();
        assert!(last.rev > rev);
        assert_eq!(last.downloads[0].download.status, Status::Ended);
        assert_eq!(last.downloads[0].items.last().unwrap().state, "saved");
        assert!(updates.windows(2).all(|two| two[0].rev < two[1].rev));
    }

    #[test]
    fn a_paused_one_without_an_order_or_a_request() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        bench.hub.reply("a", [Reply::Hold(0)]);
        let id = bench.start(&["a"]);
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        bench.hub.forget();
        let orders = Arc::new(AtomicU64::new(0));
        let written = orders.clone();
        bench.disk.hook(move |_, _| {
            written.fetch_add(1, Ordering::SeqCst);
            Act::Go
        });
        let whole = bench.engine.whole();
        assert_eq!(whole.downloads[0].download.status, Status::Paused);
        bench.advance(Duration::from_secs(60));
        assert_eq!(bench.hub.log(), []);
        assert_eq!(orders.load(Ordering::SeqCst), 0);
    }
}

// ── AC26 ────────────────────────────────────────────────────────────────────

mod offers_the_last_folder {
    use super::*;

    fn used_then_restarted() -> Bench {
        let mut bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        assert_eq!(offered(&bench), bench.base.join("system downloads"));
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        // A single file, saved elsewhere.
        bench.engine.save_dialog_opened();
        let elsewhere = bench.base.join("a.txt");
        let (folder, name) = bench.engine.save_dialog_closed(Some(elsewhere)).unwrap();
        assert_eq!(name, "a.txt");
        let mut request = bench.request(&["a"]);
        request.folder_id = folder.folder_id;
        let single = bench.engine.start(request).unwrap();
        bench.until_status(&single, Status::Ended);
        bench.restart();
        bench
    }

    fn offered(bench: &Bench) -> PathBuf {
        bench.engine.offered_folder().unwrap().display.into()
    }

    #[test]
    fn after_a_restart() {
        let bench = used_then_restarted();
        assert_eq!(offered(&bench), bench.dest);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn or_downloads_when_it_is_gone() {
        let bench = used_then_restarted();
        std::fs::remove_dir_all(&bench.dest).unwrap();
        assert_eq!(offered(&bench), bench.base.join("system downloads"));
    }
}

// ── R6 ──────────────────────────────────────────────────────────────────────

#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
mod removes_only_its_partials {
    use super::*;
    use std::fs;

    #[derive(Clone, Copy, Debug)]
    enum Then {
        Discard,
        Expiry,
        Cancel,
        Resume,
    }

    const EACH: [Then; 4] = [Then::Discard, Then::Expiry, Then::Cancel, Then::Resume];

    /// 100 KiB kept in `docs`, killed, `tamper` given the partial's path; then
    /// the order.
    fn after(then: Then, tamper: impl Fn(&Bench, &Path)) -> (Bench, String) {
        let mut bench = Bench::new();
        bench.host_file("docs/a", &bytes(MIB, 21), "ms1");
        bench.hub.reply("docs/a", [Reply::Hold(100 * KIB)]);
        let id = bench.start(&["docs/", "docs/a"]);
        bench.until("some bytes", |bench| {
            bench.view(&id).items[1].written == 100 * KIB as u64
        });
        bench.kill();
        let partial = bench
            .tree()
            .into_iter()
            .find(|name| name.ends_with(PARTIAL_END))
            .unwrap();
        tamper(&bench, &bench.dest.join("docs").join(&partial[5..]));
        bench.restart();
        match then {
            Then::Discard => bench.order(&id, Order::Discard),
            Then::Expiry => {
                bench.set(2, 7);
                bench.advance(Duration::from_millis(8 * DAY));
                assert!(bench.listed(&id).is_none());
            }
            Then::Cancel => bench.cancel(&id),
            Then::Resume => {
                bench.order(&id, Order::Resume);
                bench.until_status(&id, Status::Ended);
            }
        }
        (bench, id)
    }

    fn fetched_again(bench: &Bench, then: Then) {
        if matches!(then, Then::Resume) {
            assert_eq!(bench.hub.log()[0].range, None);
            assert!(bench.read("docs/a").unwrap() == bytes(MIB, 21));
        }
    }

    fn edit_record(bench: &Bench, edit: impl Fn(String) -> String) {
        let record = &bench.record_files()[0];
        let before = fs::read_to_string(record).unwrap();
        let after = edit(before.clone());
        assert_ne!(before, after);
        fs::write(record, after).unwrap();
    }

    #[test]
    fn a_name_that_leaves_the_folder() {
        for (outside, with_its_id) in [
            ("notes.txt", false),
            ("notes.txt", true),
            ("notes.lasterm-download", true),
        ] {
            for then in EACH {
                let (bench, _) = after(then, |bench, partial| {
                    let notes = bench.base.join(outside);
                    if with_its_id {
                        // Even the file itself, moved out.
                        fs::rename(partial, &notes).unwrap();
                    } else {
                        fs::write(&notes, vec![1; 100 * KIB]).unwrap();
                    }
                    let name = Op::name(partial).to_string();
                    let out = if cfg!(windows) {
                        format!(r"..\\..\\{outside}")
                    } else {
                        format!("../../{outside}")
                    };
                    edit_record(bench, |record| record.replace(&name, &out));
                });
                let notes = fs::read(bench.base.join(outside)).unwrap();
                assert_eq!(notes.len(), 100 * KIB, "{then:?}");
                fetched_again(&bench, then);
            }
        }
    }

    /// The folder a file goes in, under a name that leaves the destination: the
    /// record cannot be trusted, and stays as it is.
    #[test]
    fn a_folder_that_leaves_the_destination() {
        let mut bench = Bench::new();
        bench.host_file("docs/x", &bytes(200 * KIB, 28), "ms1");
        bench.hub.reply("docs/x", [Reply::Cut(100 * KIB)]);
        bench.start(&["docs/", "docs/x"]);
        bench.until_still();
        bench.kill();
        edit_record(&bench, |record| {
            let (plan, changes) = record.split_once('\n').unwrap();
            let changes = changes.replace("\"name\":\"docs\"", "\"name\":\"..\"");
            format!("{plan}\n{changes}")
        });
        let tree = bench.tree();
        bench.restart();
        assert_eq!(bench.engine.whole().downloads, []);
        assert_eq!(bench.tree(), tree);
        assert_eq!(bench.record_files().len(), 1);
    }

    /// The app's own file, under a name no partial has.
    #[test]
    fn a_name_no_partial_has() {
        for then in EACH {
            let (bench, _) = after(then, |bench, partial| {
                let name = Op::name(partial).to_string();
                fs::rename(partial, partial.with_file_name("notes.txt")).unwrap();
                edit_record(bench, |record| record.replace(&name, "notes.txt"));
            });
            let notes = bench.read("docs/notes.txt").unwrap();
            assert_eq!(notes.len(), 100 * KIB, "{then:?}");
            fetched_again(&bench, then);
        }
    }

    #[test]
    fn a_link_under_its_name() {
        for then in EACH {
            let (bench, _) = after(then, |bench, partial| {
                let target = bench.base.join("target");
                if cfg!(windows) {
                    fs::remove_file(partial).unwrap();
                    fs::create_dir(&target).unwrap();
                    fs::write(target.join("inside"), b"mine").unwrap();
                } else {
                    fs::rename(partial, &target).unwrap();
                }
                link_folder(partial, &target);
            });
            let target = bench.base.join("target");
            if cfg!(windows) {
                assert_eq!(fs::read(target.join("inside")).unwrap(), b"mine");
            } else {
                assert_eq!(fs::read(target).unwrap().len(), 100 * KIB);
            }
            let left = fs::read_dir(bench.dest.join("docs"))
                .unwrap()
                .map(Result::unwrap)
                .filter(|entry| Op::name(&entry.path()).ends_with(PARTIAL_END))
                .count();
            assert_eq!(left, 1, "{then:?}");
            fetched_again(&bench, then);
        }
    }

    #[test]
    fn another_file_under_its_name() {
        for then in EACH {
            let (bench, _) = after(then, |_, partial| {
                fs::rename(partial, partial.with_extension("moved")).unwrap();
                fs::write(partial, vec![1; 100 * KIB]).unwrap();
            });
            let left = bench
                .tree()
                .into_iter()
                .find(|name| name.ends_with(PARTIAL_END))
                .unwrap();
            assert_eq!(bench.read(&left).unwrap(), vec![1; 100 * KIB], "{then:?}");
            fetched_again(&bench, then);
        }
    }

    #[test]
    fn the_same_id_on_another_volume() {
        for then in EACH {
            let (bench, _) = after(then, |bench, _| {
                edit_record(bench, |record| {
                    let created = record.find("\"do\":\"created\"").unwrap();
                    let id = created + record[created..].find("\"id\":\"").unwrap() + 6;
                    let other = if record[id..].starts_with('1') {
                        "2"
                    } else {
                        "1"
                    };
                    format!("{}{other}{}", &record[..id], &record[id + 1..])
                });
            });
            let left = bench
                .tree()
                .into_iter()
                .find(|name| name.ends_with(PARTIAL_END))
                .unwrap();
            assert_eq!(bench.read(&left).unwrap().len(), 100 * KIB, "{then:?}");
            fetched_again(&bench, then);
        }
    }

    #[test]
    fn a_folder_that_became_a_junction_to_where_it_went() {
        for then in EACH {
            let (bench, _) = after(then, |bench, partial| {
                let docs = partial.parent().unwrap();
                let moved = bench.base.join("moved");
                fs::rename(docs, &moved).unwrap();
                link_folder(docs, &moved);
            });
            let moved: Vec<u64> = fs::read_dir(bench.base.join("moved"))
                .unwrap()
                .map(|entry| fs::metadata(entry.unwrap().path()).unwrap().len())
                .collect();
            assert_eq!(moved, [100 * KIB as u64], "{then:?}");
        }
    }
}

// ── R7 ──────────────────────────────────────────────────────────────────────

#[test]
#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
fn leaves_an_unreadable_record() {
    // What comes after the first one needs it, nothing needs the second.
    for line in ["created", "mode"] {
        let mut bench = Bench::new();
        bench.host_file("a", &bytes(MIB, 22), "ms1");
        bench.hub.always(Some(Reply::Hold(100 * KIB)));
        let first = bench.start(&["a"]);
        bench.until("some bytes", |bench| {
            bench.view(&first).items[0].written > 0
        });
        bench.order(&first, NOW);
        bench.until_status(&first, Status::Paused);
        bench.kill();
        let partials = bench.partials();
        let record = bench.record_files()[0].clone();
        let text = std::fs::read_to_string(&record).unwrap();
        let broken = text.replacen(&format!("\"do\":\"{line}\""), "\"do\":\"???\"", 1);
        assert_ne!(text, broken);
        std::fs::write(&record, &broken).unwrap();
        std::fs::write(bench.records().join("empty.jsonl"), b"").unwrap();
        bench.restart();
        bench.set(2, 7);
        bench.advance(Duration::from_millis(30 * DAY));
        assert_eq!(bench.engine.whole().downloads, []);
        assert_eq!(std::fs::read_to_string(&record).unwrap(), broken);
        assert_eq!(bench.record_files().len(), 2);
        assert_eq!(bench.partials(), partials);
        bench.hub.always(None);
        let second = bench.start(&["a"]);
        bench.until_status(&second, Status::Ended);
        assert_eq!(bench.items(&second), ["saved"]);
    }
}

mod does_nothing_it_cannot_record {
    use super::*;

    fn cannot_record(bench: &Bench) {
        bench.disk.hook(|op, when| match op {
            Op::Record(_) if when == When::Before => Act::Fail(denied()),
            _ => Act::Go,
        });
    }

    #[test]
    fn a_cancel_removes_nothing_and_says_so() {
        let bench = Bench::new();
        bench.host_file("a", &bytes(MIB, 23), "ms1");
        bench.hub.reply("a", [Reply::Hold(100 * KIB)]);
        let id = bench.start(&["a"]);
        bench.until("some bytes", |bench| bench.view(&id).items[0].written > 0);
        bench.order(&id, NOW);
        bench.until_status(&id, Status::Paused);
        cannot_record(&bench);
        for order in [Order::Cancel { items: None }, Order::Discard] {
            let refusal = bench.engine.order(&id, order).unwrap_err();
            assert!(refusal.starts_with("NOT_RECORDED: "), "{refusal}");
            assert_eq!(bench.items(&id), ["waiting"]);
            assert_eq!(bench.partials().len(), 1);
        }
    }

    #[test]
    fn a_new_file_is_not_created() {
        let bench = Bench::new();
        bench.host_file("a", b"a", "ms1");
        cannot_record(&bench);
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Interrupted);
        assert_eq!(
            bench.view(&id).download.interruption,
            Some(Interruption::NotRecorded)
        );
        assert_eq!(bench.tree(), [""; 0]);
    }

    #[test]
    fn a_folder_is_not_created() {
        let bench = Bench::new();
        cannot_record(&bench);
        let id = bench.start(&["docs/"]);
        bench.until_status(&id, Status::Interrupted);
        assert_eq!(bench.tree(), [""; 0]);
    }
}

// ── R8 ──────────────────────────────────────────────────────────────────────

const LOGGED_RUN: &str = "download_engine::tests::a_run_whose_log_is_read";

/// Run by `logs_no_name`, in a process whose output it reads.
#[test]
#[ignore = "run by logs_no_name"]
#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
fn a_run_whose_log_is_read() {
    let mut bench = Bench::new();
    eprintln!("the run writes here");
    bench.dest = bench.base.join("destzebra");
    std::fs::create_dir(&bench.dest).unwrap();
    for name in ["foldzebra/savedzebra", "refusedzebra", "unplacedzebra"] {
        bench.host_file(name, b"theirs", "ms1");
    }
    bench
        .hub
        .reply("refusedzebra", [Reply::Refuse(403, "PATH_FORBIDDEN")]);
    bench.disk.hook(|op, when| {
        let unplaced = op.takes("unplacedzebra") || op.removes_a_partial();
        if when == When::Before && unplaced {
            Act::Fail(denied())
        } else {
            Act::Go
        }
    });
    let id = bench.start(&[
        "foldzebra/",
        "foldzebra/savedzebra",
        "refusedzebra",
        "unplacedzebra",
    ]);
    bench.until_status(&id, Status::Ended);
    assert_eq!(bench.items(&id), ["saved", "saved", "failed", "failed"]);
    bench.order(&id, Order::Discard);
    let mut refused = bench.request(&["okzebra/"]);
    refused.items[0].name = "badzebra/..".to_string();
    bench.engine.start(refused).unwrap_err();
    std::fs::write(bench.records().join("recordzebra.jsonl"), b"{}\n").unwrap();
    bench.restart();
}

#[test]
fn logs_no_name() {
    let run = std::process::Command::new(std::env::current_exe().unwrap())
        .args([LOGGED_RUN, "--exact", "--ignored", "--nocapture"])
        .output()
        .unwrap();
    let log = format!(
        "{}{}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr)
    );
    assert!(run.status.success(), "{log}");
    assert!(log.contains("the run writes here"), "{log}");
    assert!(!log.contains("zebra"), "{log}");
}

// ── W5 ──────────────────────────────────────────────────────────────────────

#[expect(clippy::disallowed_methods, reason = "a test's own folder")]
mod show_in_folder {
    use super::*;

    #[test]
    fn selects_a_file_downloaded_alone_under_the_name_it_took() {
        let bench = Bench::new();
        bench.host_file("a.log", b"new", "ms1");
        bench.write("a.log", b"old");
        bench.hub.reply("a.log", [Reply::Hold(1)]);
        let id = bench.start_counted(&["a.log"], Some(Answer::KeepBoth));
        bench.until("a.log", |bench| bench.hub.open().len() == 1);
        // Nothing has its name yet.
        assert_eq!(
            bench.engine.to_reveal(&id),
            Ok(Reveal::Folder(bench.dest.clone()))
        );
        bench.hub.release("a.log");
        bench.until_status(&id, Status::Ended);
        let taken = bench.dest.join("a (2).log");
        assert_eq!(bench.engine.to_reveal(&id), Ok(Reveal::File(taken.clone())));
        // Moved away since: its folder is still there to show.
        std::fs::remove_file(taken).unwrap();
        assert_eq!(
            bench.engine.to_reveal(&id),
            Ok(Reveal::Folder(bench.dest.clone()))
        );
    }

    #[test]
    fn shows_the_destination_of_several_and_says_when_it_is_gone() {
        let bench = Bench::new();
        for name in ["a", "b"] {
            bench.host_file(name, b"x", "ms1");
        }
        let id = bench.start(&["a", "b"]);
        bench.until_status(&id, Status::Ended);
        assert_eq!(
            bench.engine.to_reveal(&id),
            Ok(Reveal::Folder(bench.dest.clone()))
        );
        std::fs::remove_dir_all(&bench.dest).unwrap();
        assert_eq!(
            bench.engine.to_reveal(&id),
            Err("FOLDER_MISSING: The destination folder is not there".to_string())
        );
        assert_eq!(
            bench.engine.to_reveal("another"),
            Err("UNKNOWN_DOWNLOAD: it is no longer there".to_string())
        );
    }
}
