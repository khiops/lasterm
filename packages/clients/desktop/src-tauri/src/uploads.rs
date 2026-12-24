//! This window's uploads (#837) and the app's downloads (#840), as quitting and
//! the tray see them.
//!
//! The page holds the uploads: their files, their handles, their progress. The
//! shell only hears a summary, on every change. The download engine is in the
//! shell, and gives its own. They serve two things:
//!
//! - **Quitting asks** while some run: quit now and resume them at the next
//!   start, quit once they end, or cancel. "Once they end" is a quit that waits
//!   here, in [`QuitGate`], until none is left of either.
//! - **The tray says how they go**, in its tooltip and in the first line of its
//!   menu (Linux shows no tray tooltips): [`tray_text`], changed at most once a
//!   second by [`TrayTextThrottle`].
//!
//! While there is neither, every quit proceeds without a question, and the tray
//! keeps its "Lasterm" and its menu.
//!
//! Everything here is plain state, so that the rules are testable without a
//! window; `lib.rs` carries the answers out.

use crate::download_engine::Report as DownloadsReport;
use crate::native_messages::{self, Message};
use serde::Serialize;
use std::time::{Duration, Instant};

/// The tray's text while no transfer runs: the one it was built with, this
/// build's product name ("Lasterm", or "Lasterm Dev", #1084).
pub fn tray_text_idle() -> &'static str {
    crate::channel::product_name()
}

/// The longest tooltip a Windows notification-area icon shows: 128 UTF-16
/// units, its terminating null included. Tray text stays within it.
pub const TRAY_TOOLTIP_MAX_UTF16: usize = 127;

/// The tray's text changes at most this often, so a fast upload does not
/// redraw it with every chunk.
pub const TRAY_TEXT_MIN_INTERVAL: Duration = Duration::from_secs(1);

/// What the page last said about the uploads this window sends.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UploadsReport {
    /// Uploads that have not ended: queued, sending, verifying, or waiting
    /// for an answer.
    pub in_progress: u32,
    /// Of those, the ones stopped on a conflict until someone answers.
    pub waiting: u32,
    /// Uploads that ended failed and are still listed. Said in the tray while
    /// others run; they keep nothing open.
    pub failed: u32,
    /// How far the bytes of those in progress are, in whole percent.
    pub percent: Option<u8>,
}

impl UploadsReport {
    /// The page's numbers, made consistent: no more waiting than in progress,
    /// a percentage floored into 0–100 (99.6 % is not done), and none for a
    /// value that is not a number.
    pub fn from_page(in_progress: u32, waiting: u32, failed: u32, percent: Option<f64>) -> Self {
        Self {
            in_progress,
            waiting: waiting.min(in_progress),
            failed,
            percent: percent
                .filter(|value| value.is_finite())
                .map(|value| value.clamp(0.0, 100.0).floor() as u8),
        }
    }

    /// Uploads still moving bytes, or queued to.
    fn moving(&self) -> u32 {
        self.in_progress - self.waiting
    }
}

/// What a waiting quit does once the uploads end: quit, or the restart a
/// window background asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Ending {
    Quit,
    Restart,
}

/// The three answers to "N uploads in progress".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    /// Quit (or restart) now; the uploads are offered again at the next start.
    ResumeLater,
    /// Quit (or restart) once every upload of this window has ended.
    WhenFinished,
    /// Keep everything as it was.
    Cancel,
}

/// What a quit gesture does, given the uploads and downloads.
#[derive(Debug, PartialEq, Eq)]
pub enum Start {
    /// None runs: quit, asking nothing.
    Proceed,
    /// Ask, naming how many uploads and downloads run.
    Ask { in_progress: u32, downloads: u32 },
    /// The question is already on screen; it answers this gesture too.
    AlreadyAsking,
}

/// What the shell must do after an answer, a report or a cancel.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Nothing,
    /// Quit (or restart) now.
    End(Ending),
    /// The quit (or restart) now waits for the uploads. A quit hides the
    /// window; `notify` counts the uploads already waiting for an answer, which
    /// nobody sees in a hidden window unless told.
    Wait {
        ending: Ending,
        notify: Option<u32>,
    },
    /// While a quit waits, more uploads stopped on a question in the hidden
    /// window: tell someone, once, since the app cannot end until they are
    /// answered.
    Notify {
        waiting: u32,
    },
}

/// A quit that waits for the uploads to end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pending {
    ending: Ending,
    /// How many waiting uploads were already told about. Lowered when one is
    /// answered, so the next one to wait is told about too.
    waiting_told: u32,
}

/// The question asked when quitting while uploads run, and the quit that
/// waits for them.
#[derive(Debug, Default)]
pub struct QuitGate {
    report: UploadsReport,
    seq: u64,
    downloads: DownloadsReport,
    downloads_rev: u64,
    asking: Option<Ending>,
    pending: Option<Pending>,
}

impl QuitGate {
    /// A quit (or restart) gesture.
    pub fn request(&mut self, ending: Ending) -> Start {
        if self.asking.is_some() {
            return Start::AlreadyAsking;
        }
        if self.none_in_progress() {
            return Start::Proceed;
        }
        self.asking = Some(ending);
        Start::Ask {
            in_progress: self.report.in_progress,
            downloads: self.downloads.in_progress,
        }
    }

    fn none_in_progress(&self) -> bool {
        self.report.in_progress == 0 && self.downloads.in_progress == 0
    }

    fn waiting(&self) -> u32 {
        self.report.waiting + self.downloads.waiting
    }

    /// The answer to the question [`Self::request`] asked for.
    pub fn answer(&mut self, answer: Answer) -> Step {
        let Some(ending) = self.asking.take() else {
            return Step::Nothing;
        };
        match answer {
            // A quit already waiting keeps waiting: Cancel changes nothing.
            Answer::Cancel => Step::Nothing,
            Answer::ResumeLater => {
                self.pending = None;
                Step::End(ending)
            }
            // They may all have ended while the question was on screen.
            Answer::WhenFinished if self.none_in_progress() => {
                self.pending = None;
                Step::End(ending)
            }
            Answer::WhenFinished => {
                let waiting = self.waiting();
                self.pending = Some(Pending {
                    ending,
                    waiting_told: waiting,
                });
                Step::Wait {
                    ending,
                    // A restart keeps its window on screen, question and all.
                    notify: (ending == Ending::Quit && waiting > 0).then_some(waiting),
                }
            }
        }
    }

    /// A report from the page. `seq` grows with each report a page sends; one
    /// that is not above the last arrived out of order and is dropped, since
    /// the page's calls run concurrently and a stale "1 in progress" landing
    /// after the final "0" would hold a waiting quit open for ever.
    pub fn report(&mut self, seq: u64, report: UploadsReport) -> Step {
        if seq <= self.seq {
            return Step::Nothing;
        }
        self.seq = seq;
        self.report = report;
        self.follow()
    }

    /// The download engine's report. A `rev` not above the last arrived out of
    /// order, as for the page's.
    pub fn report_downloads(&mut self, rev: u64, downloads: DownloadsReport) -> Step {
        if rev <= self.downloads_rev {
            return Step::Nothing;
        }
        self.downloads_rev = rev;
        self.downloads = downloads;
        self.follow()
    }

    /// What a waiting quit does now that a report changed.
    fn follow(&mut self) -> Step {
        let none = self.none_in_progress();
        let waiting = self.waiting();
        let Some(pending) = self.pending.as_mut() else {
            return Step::Nothing;
        };
        if none {
            let ending = pending.ending;
            self.pending = None;
            return Step::End(ending);
        }
        let told = pending.waiting_told;
        pending.waiting_told = waiting;
        if pending.ending == Ending::Quit && waiting > told {
            Step::Notify { waiting }
        } else {
            Step::Nothing
        }
    }

    /// A new document in the window: it holds no uploads yet, and numbers its
    /// reports from the start again. The old document's uploads went with it, so
    /// a waiting quit ends now, unless downloads, which the shell runs, go on.
    pub fn page_started(&mut self) -> Step {
        self.seq = 0;
        self.report = UploadsReport::default();
        self.follow()
    }

    /// Cancel the quit that waits, from the tray or the page. True when there
    /// was one.
    pub fn cancel_pending(&mut self) -> bool {
        self.pending.take().is_some()
    }

    pub fn pending(&self) -> Option<Ending> {
        self.pending.map(|pending| pending.ending)
    }

    pub fn uploads(&self) -> UploadsReport {
        self.report
    }

    pub fn downloads(&self) -> DownloadsReport {
        self.downloads
    }
}

fn plural(count: u32, one: Message, many: Message, locale: &str) -> String {
    let message = if count == 1 { one } else { many };
    message.with(locale, count)
}

/// Keep the throttled and queued tray values independent of the language in
/// effect when the report arrived.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct TrayTransferStatus {
    uploads: UploadsReport,
    downloads: DownloadsReport,
    pending: Option<Ending>,
}

impl TrayTransferStatus {
    pub(super) fn new(
        uploads: UploadsReport,
        downloads: DownloadsReport,
        pending: Option<Ending>,
    ) -> Self {
        Self {
            uploads,
            downloads,
            pending,
        }
    }

    pub(super) fn text(self, locale: &str) -> String {
        let name = tray_text_idle();
        if self.downloads.in_progress == 0 {
            return localized_tray_text(name, &self.uploads, self.pending, locale);
        }
        tray_text_with_downloads(name, self, locale)
    }
}

/// "2 uploads and 1 download", or the only one of the two there is.
fn transfers(uploads: u32, downloads: u32, locale: &str) -> String {
    use native_messages::*;

    let ups = || plural(uploads, UPLOAD_COUNT_ONE, UPLOAD_COUNT_MANY, locale);
    let downs = || plural(downloads, DOWNLOAD_COUNT_ONE, DOWNLOAD_COUNT_MANY, locale);
    match (uploads, downloads) {
        (_, 0) => ups(),
        (0, _) => downs(),
        _ => TWO_TRANSFERS.with_pair(locale, ups(), downs()),
    }
}

/// The tray's text while downloads are in progress. Both percentages together
/// would say nothing, so it is shown while only one of the two runs.
fn tray_text_with_downloads(name: &str, status: TrayTransferStatus, locale: &str) -> String {
    use native_messages::*;

    let TrayTransferStatus {
        uploads,
        downloads,
        pending,
    } = status;
    let what = transfers(uploads.in_progress, downloads.in_progress, locale);
    let mut parts = vec![match pending {
        Some(Ending::Quit) => TRAY_QUIT_AFTER.with(locale, what),
        Some(Ending::Restart) => TRAY_RESTART_AFTER.with(locale, what),
        None => what,
    }];
    let moving = downloads.in_progress > downloads.waiting;
    if let Some(percent) = downloads
        .percent
        .filter(|_| moving && uploads.in_progress == 0)
    {
        parts.push(TRAY_PERCENT.with(locale, percent));
    }
    let waiting = uploads.waiting + downloads.waiting;
    if waiting > 0 {
        parts.push(TRAY_WAITING.with(locale, waiting));
    }
    if uploads.failed > 0 {
        parts.push(TRAY_FAILED.with(locale, uploads.failed));
    }
    fitted(name, &parts)
}

#[cfg(test)]
fn tray_text_for(name: &str, uploads: &UploadsReport, pending: Option<Ending>) -> String {
    localized_tray_text(name, uploads, pending, native_messages::ENGLISH)
}

fn localized_tray_text(
    name: &str,
    uploads: &UploadsReport,
    pending: Option<Ending>,
    locale: &str,
) -> String {
    use native_messages::*;

    if uploads.in_progress == 0 {
        return name.to_string();
    }
    let mut parts = Vec::with_capacity(4);
    let count = uploads.in_progress;
    let all_waiting = uploads.moving() == 0;
    let waiting = || plural(uploads.waiting, TRAY_WAITING_ONE, TRAY_WAITING_MANY, locale);
    parts.push(match pending {
        Some(Ending::Quit) => plural(count, TRAY_QUIT_ONE, TRAY_QUIT_MANY, locale),
        Some(Ending::Restart) => plural(count, TRAY_RESTART_ONE, TRAY_RESTART_MANY, locale),
        None if all_waiting => waiting(),
        None => plural(count, UPLOAD_COUNT_ONE, UPLOAD_COUNT_MANY, locale),
    });
    if let Some(percent) = uploads.percent.filter(|_| !all_waiting) {
        parts.push(TRAY_PERCENT.with(locale, percent));
    }
    if uploads.waiting > 0 && !(all_waiting && pending.is_none()) {
        parts.push(waiting());
    }
    if uploads.failed > 0 {
        parts.push(TRAY_FAILED.with(locale, uploads.failed));
    }
    fitted(name, &parts)
}

fn fitted(name: &str, parts: &[String]) -> String {
    let mut text = format!("{name} — {}", parts.join(" · "));
    // Drop trailing detail whole so the Windows tooltip still has complete
    // words and no split surrogate pairs.
    while text.encode_utf16().count() > TRAY_TOOLTIP_MAX_UTF16 {
        let Some(separator) = text.rfind(" · ") else {
            return name.to_owned();
        };
        text.truncate(separator);
    }
    text
}

/// What to do with a new tray text.
#[derive(Debug, PartialEq, Eq)]
pub enum TrayTextStep {
    /// Show it now: [`TrayTextThrottle::shown`] is the text to show.
    Show,
    /// Too soon after the last change: offer it again after this delay, by
    /// [`TrayTextThrottle::timer_fired`].
    Later(Duration),
    /// Nothing to change, or a timer is already set for it.
    Keep,
}

/// Keeps the tray's text changing at most once a second, and only when it
/// differs. The latest text wins: one offered while a change waits for its
/// slot replaces the one that waited.
#[derive(Debug, Default)]
pub struct TrayTextThrottle<T> {
    shown: T,
    shown_at: Option<Instant>,
    queued: Option<T>,
    timer_set: bool,
}

impl<T: Eq> TrayTextThrottle<T> {
    pub fn offer(&mut self, text: T, now: Instant) -> TrayTextStep {
        if text == self.shown {
            // Back to what is shown: whatever waited is no longer news.
            self.queued = None;
            return TrayTextStep::Keep;
        }
        if let Some(at) = self.shown_at {
            let since = now.saturating_duration_since(at);
            if since < TRAY_TEXT_MIN_INTERVAL {
                self.queued = Some(text);
                if self.timer_set {
                    return TrayTextStep::Keep;
                }
                self.timer_set = true;
                return TrayTextStep::Later(TRAY_TEXT_MIN_INTERVAL - since);
            }
        }
        self.shown = text;
        self.shown_at = Some(now);
        self.queued = None;
        TrayTextStep::Show
    }

    /// The delay [`TrayTextStep::Later`] asked for has passed.
    pub fn timer_fired(&mut self, now: Instant) -> TrayTextStep {
        self.timer_set = false;
        match self.queued.take() {
            Some(text) => self.offer(text, now),
            None => TrayTextStep::Keep,
        }
    }

    pub fn shown(&self) -> &T {
        &self.shown
    }
}

/// The tray menu's lines above "Show Lasterm" and "Quit", which exist only
/// while there is something to say: none while no transfer runs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TrayMenuTop {
    /// The tray's text as a disabled first line.
    pub status: bool,
    /// "Cancel quit when finished" (or restart), while one waits.
    pub cancel: Option<Ending>,
}

impl TrayMenuTop {
    pub fn for_state(shown: &str, pending: Option<Ending>) -> Self {
        Self {
            status: shown != tray_text_idle(),
            cancel: pending,
        }
    }

    pub fn is_empty(&self) -> bool {
        !self.status && self.cancel.is_none()
    }
}

/// The words of the tray menu's line that cancels a waiting quit.
pub fn cancel_pending_label(ending: Ending, locale: &str) -> &'static str {
    let message = match ending {
        Ending::Quit => native_messages::CANCEL_PENDING_QUIT,
        Ending::Restart => native_messages::CANCEL_PENDING_RESTART,
    };
    message.text(locale)
}

/// The words of the question, and of its three buttons.
#[derive(Debug, PartialEq, Eq)]
pub struct Question {
    pub title: &'static str,
    pub message: String,
    pub resume_later: &'static str,
    pub when_finished: &'static str,
    pub cancel: &'static str,
}

/// `at_risk`: the downloads' record cannot be written now.
pub fn question(
    ending: Ending,
    in_progress: u32,
    downloads: u32,
    at_risk: bool,
    locale: &str,
) -> Question {
    use native_messages::*;

    let (title, one, many, resume, finish) = match ending {
        Ending::Quit => (
            QUIT_TITLE,
            QUIT_UPLOAD_ONE,
            QUIT_UPLOAD_MANY,
            QUIT_RESUME_LATER,
            QUIT_WHEN_FINISHED,
        ),
        Ending::Restart => (
            RESTART_TITLE,
            RESTART_UPLOAD_ONE,
            RESTART_UPLOAD_MANY,
            RESTART_RESUME_LATER,
            RESTART_WHEN_FINISHED,
        ),
    };
    let [resume_later, when_finished, cancel] = consent_labels(locale, [resume, finish, CANCEL]);
    let mut message = if downloads == 0 {
        plural(in_progress, one, many, locale)
    } else {
        let both = match ending {
            Ending::Quit => QUIT_TRANSFERS,
            Ending::Restart => RESTART_TRANSFERS,
        };
        both.with(locale, transfers(in_progress, downloads, locale))
    };
    if downloads > 0 && at_risk {
        message.push_str("\n\n");
        message.push_str(DOWNLOAD_PROGRESS_AT_RISK.text(locale));
    }
    Question {
        title: title.text(locale),
        message,
        resume_later,
        when_finished,
        cancel,
    }
}

impl Question {
    pub(super) fn has_distinct_actions(&self) -> bool {
        native_messages::distinct(&[self.resume_later, self.when_finished, self.cancel])
    }
}

/// The answer a pressed button's label gives. Anything else, the dialog closed
/// by Esc or its close box included, is Cancel.
pub fn answer_for_label(question: &Question, label: &str) -> Answer {
    if !question.has_distinct_actions() || label == question.cancel {
        Answer::Cancel
    } else if label == question.resume_later {
        Answer::ResumeLater
    } else if label == question.when_finished {
        Answer::WhenFinished
    } else {
        Answer::Cancel
    }
}

/// The words of the notice that asks for an answer a waiting quit needs. Other
/// uploads may run beside the ones waiting, or none: "any other uploads". With
/// `downloads`, some of those waiting are downloads, which may wait for their host.
pub fn waiting_notice(waiting: u32, downloads: bool, locale: &str) -> String {
    if downloads {
        native_messages::WAITING_NOTICE_TRANSFERS.with(locale, waiting)
    } else if waiting == 1 {
        native_messages::WAITING_NOTICE_ONE.text(locale).to_owned()
    } else {
        native_messages::WAITING_NOTICE_MANY.with(locale, waiting)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use native_messages::ENGLISH;

    fn running(in_progress: u32) -> UploadsReport {
        UploadsReport {
            in_progress,
            ..UploadsReport::default()
        }
    }

    fn gate_with(report: UploadsReport) -> QuitGate {
        let mut gate = QuitGate::default();
        assert_eq!(gate.report(1, report), Step::Nothing);
        gate
    }

    #[test]
    fn a_quit_with_no_upload_reported_asks_nothing() {
        let mut gate = QuitGate::default();
        assert_eq!(gate.request(Ending::Quit), Start::Proceed);
        assert_eq!(gate.request(Ending::Restart), Start::Proceed);

        let mut gate = gate_with(running(0));
        assert_eq!(gate.request(Ending::Quit), Start::Proceed);
    }

    #[test]
    fn a_quit_while_uploads_run_asks_once_with_their_count() {
        let mut gate = gate_with(running(2));
        assert_eq!(
            gate.request(Ending::Quit),
            Start::Ask {
                in_progress: 2,
                downloads: 0
            }
        );
        // A second gesture while the question is up does not ask again.
        assert_eq!(gate.request(Ending::Quit), Start::AlreadyAsking);
    }

    #[test]
    fn quit_and_resume_later_quits_now() {
        let mut gate = gate_with(running(2));
        gate.request(Ending::Quit);
        assert_eq!(gate.answer(Answer::ResumeLater), Step::End(Ending::Quit));
        assert_eq!(gate.pending(), None);
    }

    #[test]
    fn cancel_keeps_everything_as_it_was() {
        let mut gate = gate_with(running(2));
        gate.request(Ending::Quit);
        assert_eq!(gate.answer(Answer::Cancel), Step::Nothing);
        assert_eq!(gate.pending(), None);
        // And the next gesture asks again.
        assert_eq!(
            gate.request(Ending::Quit),
            Start::Ask {
                in_progress: 2,
                downloads: 0
            }
        );
    }

    #[test]
    fn an_answer_nobody_asked_for_does_nothing() {
        let mut gate = gate_with(running(2));
        assert_eq!(gate.answer(Answer::ResumeLater), Step::Nothing);
    }

    #[test]
    fn quit_when_finished_waits_then_quits_when_the_last_upload_ends() {
        let mut gate = gate_with(running(2));
        gate.request(Ending::Quit);
        assert_eq!(
            gate.answer(Answer::WhenFinished),
            Step::Wait {
                ending: Ending::Quit,
                notify: None
            }
        );
        assert_eq!(gate.pending(), Some(Ending::Quit));

        // One ends, failed or placed: the other still runs.
        let one_left = UploadsReport {
            in_progress: 1,
            failed: 1,
            ..UploadsReport::default()
        };
        assert_eq!(gate.report(2, one_left), Step::Nothing);
        assert_eq!(gate.pending(), Some(Ending::Quit));

        // The last one fails: failures keep nothing open.
        let none_left = UploadsReport {
            failed: 2,
            ..UploadsReport::default()
        };
        assert_eq!(gate.report(3, none_left), Step::End(Ending::Quit));
        assert_eq!(gate.pending(), None);
    }

    #[test]
    fn quit_when_finished_quits_at_once_when_they_ended_during_the_question() {
        let mut gate = gate_with(running(1));
        gate.request(Ending::Quit);
        assert_eq!(gate.report(2, running(0)), Step::Nothing);
        assert_eq!(gate.answer(Answer::WhenFinished), Step::End(Ending::Quit));
    }

    #[test]
    fn an_upload_waiting_for_an_answer_keeps_the_app_open_and_is_told_once() {
        let mut gate = gate_with(running(2));
        gate.request(Ending::Quit);
        gate.answer(Answer::WhenFinished);

        let one_waits = UploadsReport {
            in_progress: 1,
            waiting: 1,
            ..UploadsReport::default()
        };
        assert_eq!(gate.report(2, one_waits), Step::Notify { waiting: 1 });
        // The same upload still waiting: no second notice, and no quit.
        let progress_elsewhere = UploadsReport {
            percent: Some(80),
            ..one_waits
        };
        assert_eq!(gate.report(3, progress_elsewhere), Step::Nothing);
        assert_eq!(gate.pending(), Some(Ending::Quit));

        // Answered, it runs again; another one later is told about too.
        assert_eq!(gate.report(4, running(1)), Step::Nothing);
        assert_eq!(gate.report(5, one_waits), Step::Notify { waiting: 1 });
        // Then it ends, and so does the app.
        assert_eq!(gate.report(6, running(0)), Step::End(Ending::Quit));
    }

    #[test]
    fn a_quit_decided_while_an_upload_already_waits_tells_at_once() {
        let mut gate = gate_with(UploadsReport {
            in_progress: 3,
            waiting: 2,
            ..UploadsReport::default()
        });
        gate.request(Ending::Quit);
        assert_eq!(
            gate.answer(Answer::WhenFinished),
            Step::Wait {
                ending: Ending::Quit,
                notify: Some(2)
            }
        );
        // Those two are not told about again.
        assert_eq!(
            gate.report(
                2,
                UploadsReport {
                    in_progress: 2,
                    waiting: 2,
                    ..UploadsReport::default()
                }
            ),
            Step::Nothing
        );
    }

    #[test]
    fn the_waiting_quit_is_cancelled_from_the_tray_or_the_page() {
        let mut gate = gate_with(running(1));
        gate.request(Ending::Quit);
        gate.answer(Answer::WhenFinished);
        assert!(gate.cancel_pending());
        assert_eq!(gate.pending(), None);
        assert!(!gate.cancel_pending());
        // Cancelled, the uploads ending no longer quits.
        assert_eq!(gate.report(2, running(0)), Step::Nothing);
    }

    #[test]
    fn asking_again_while_a_quit_waits_can_quit_now_or_keep_it() {
        let mut gate = gate_with(running(1));
        gate.request(Ending::Quit);
        gate.answer(Answer::WhenFinished);

        // The tray's Quit, while it waits: Cancel keeps the waiting quit.
        assert_eq!(
            gate.request(Ending::Quit),
            Start::Ask {
                in_progress: 1,
                downloads: 0
            }
        );
        assert_eq!(gate.answer(Answer::Cancel), Step::Nothing);
        assert_eq!(gate.pending(), Some(Ending::Quit));

        // Resume later quits now.
        gate.request(Ending::Quit);
        assert_eq!(gate.answer(Answer::ResumeLater), Step::End(Ending::Quit));
        assert_eq!(gate.pending(), None);
    }

    #[test]
    fn a_restart_asks_the_same_and_waits_the_same() {
        let mut gate = gate_with(running(1));
        assert_eq!(
            gate.request(Ending::Restart),
            Start::Ask {
                in_progress: 1,
                downloads: 0
            }
        );
        assert_eq!(
            gate.answer(Answer::WhenFinished),
            Step::Wait {
                ending: Ending::Restart,
                notify: None
            }
        );
        assert_eq!(gate.report(2, running(0)), Step::End(Ending::Restart));
    }

    #[test]
    fn a_waiting_restart_keeps_its_window_and_needs_no_notice() {
        let one_waits = UploadsReport {
            in_progress: 2,
            waiting: 1,
            ..UploadsReport::default()
        };
        let mut gate = gate_with(one_waits);
        gate.request(Ending::Restart);
        assert_eq!(
            gate.answer(Answer::WhenFinished),
            Step::Wait {
                ending: Ending::Restart,
                notify: None
            }
        );
        let both_wait = UploadsReport {
            waiting: 2,
            ..one_waits
        };
        assert_eq!(gate.report(2, both_wait), Step::Nothing);
        assert_eq!(gate.pending(), Some(Ending::Restart));
    }

    #[test]
    fn a_report_that_arrives_late_is_dropped() {
        let mut gate = gate_with(running(1));
        gate.request(Ending::Quit);
        gate.answer(Answer::WhenFinished);
        assert_eq!(gate.report(3, running(0)), Step::End(Ending::Quit));
        // The "1 in progress" sent before it lands after it.
        assert_eq!(gate.report(2, running(1)), Step::Nothing);
        assert_eq!(gate.uploads(), running(0));
    }

    #[test]
    fn a_new_document_holds_no_uploads_and_ends_a_waiting_quit() {
        let mut gate = gate_with(running(1));
        assert_eq!(gate.page_started(), Step::Nothing);
        assert_eq!(gate.request(Ending::Quit), Start::Proceed);

        let mut gate = gate_with(running(1));
        gate.request(Ending::Quit);
        gate.answer(Answer::WhenFinished);
        assert_eq!(gate.page_started(), Step::End(Ending::Quit));
        // Its reports count from the start again.
        assert_eq!(gate.report(1, running(2)), Step::Nothing);
        assert_eq!(gate.uploads(), running(2));
    }

    #[test]
    fn the_page_numbers_are_made_consistent() {
        assert_eq!(
            UploadsReport::from_page(2, 5, 1, Some(64.9)),
            UploadsReport {
                in_progress: 2,
                waiting: 2,
                failed: 1,
                percent: Some(64)
            }
        );
        assert_eq!(
            UploadsReport::from_page(1, 0, 0, Some(99.99)).percent,
            Some(99)
        );
        assert_eq!(
            UploadsReport::from_page(1, 0, 0, Some(140.0)).percent,
            Some(100)
        );
        assert_eq!(
            UploadsReport::from_page(1, 0, 0, Some(-3.0)).percent,
            Some(0)
        );
        assert_eq!(
            UploadsReport::from_page(1, 0, 0, Some(f64::NAN)).percent,
            None
        );
        assert_eq!(UploadsReport::from_page(1, 0, 0, None).percent, None);
    }

    fn report(in_progress: u32, waiting: u32, failed: u32, percent: Option<u8>) -> UploadsReport {
        UploadsReport {
            in_progress,
            waiting,
            failed,
            percent,
        }
    }

    #[test]
    fn the_tray_text_says_how_the_uploads_go() {
        assert_eq!(
            tray_text_for("Lasterm", &UploadsReport::default(), None),
            "Lasterm"
        );
        // Failures alone keep nothing running, and the tray goes back to its name.
        assert_eq!(
            tray_text_for("Lasterm", &report(0, 0, 3, None), None),
            "Lasterm"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(2, 0, 1, Some(64)), None),
            "Lasterm — 2 uploads · 64 % · 1 failed"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 0, 0, None), None),
            "Lasterm — 1 upload"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 1, 0, Some(30)), None),
            "Lasterm — 1 waiting for an answer"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(3, 1, 2, Some(40)), None),
            "Lasterm — 3 uploads · 40 % · 1 waiting for an answer · 2 failed"
        );
    }

    #[test]
    fn the_tray_text_says_the_quit_that_waits() {
        assert_eq!(
            tray_text_for("Lasterm", &report(2, 0, 0, Some(64)), Some(Ending::Quit)),
            "Lasterm — quits when 2 uploads finish · 64 %"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 0, 0, Some(5)), Some(Ending::Restart)),
            "Lasterm — restarts when 1 upload finishes · 5 %"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 1, 0, Some(5)), Some(Ending::Quit)),
            "Lasterm — quits when 1 upload finishes · 1 waiting for an answer"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(0, 0, 1, None), Some(Ending::Quit)),
            "Lasterm"
        );
    }

    #[test]
    fn the_longest_tray_text_fits_a_windows_tooltip() {
        for pending in [None, Some(Ending::Quit), Some(Ending::Restart)] {
            for waiting in [0, 1, u32::MAX - 1, u32::MAX] {
                let text = tray_text_for(
                    "Lasterm",
                    &report(u32::MAX, waiting, u32::MAX, Some(100)),
                    pending,
                );
                let units = text.encode_utf16().count();
                assert!(
                    units <= TRAY_TOOLTIP_MAX_UTF16,
                    "{units} UTF-16 units: {text}"
                );
            }
        }
    }

    #[test]
    fn the_tray_text_changes_at_once_then_at_most_once_a_second() {
        let start = Instant::now();
        let mut throttle = TrayTextThrottle {
            shown: tray_text_idle().to_owned(),
            ..TrayTextThrottle::default()
        };
        assert_eq!(throttle.shown(), tray_text_idle());

        // The first change shows at once.
        assert_eq!(throttle.offer("A".into(), start), TrayTextStep::Show);
        assert_eq!(throttle.shown(), "A");

        // The next, 300 ms later, waits for the rest of the second.
        let soon = start + Duration::from_millis(300);
        assert_eq!(
            throttle.offer("B".into(), soon),
            TrayTextStep::Later(Duration::from_millis(700))
        );
        assert_eq!(throttle.shown(), "A");
        // A newer one replaces it without a second timer.
        assert_eq!(
            throttle.offer("C".into(), start + Duration::from_millis(600)),
            TrayTextStep::Keep
        );
        assert_eq!(throttle.shown(), "A");

        // When the second is up, the latest shows.
        let second = start + TRAY_TEXT_MIN_INTERVAL;
        assert_eq!(throttle.timer_fired(second), TrayTextStep::Show);
        assert_eq!(throttle.shown(), "C");
        assert_eq!(throttle.timer_fired(second), TrayTextStep::Keep);
    }

    #[test]
    fn the_tray_text_is_set_only_when_it_changes() {
        let start = Instant::now();
        let mut throttle = TrayTextThrottle {
            shown: tray_text_idle().to_owned(),
            ..TrayTextThrottle::default()
        };
        // "Lasterm" again, as every report says while none runs: nothing to set.
        assert_eq!(
            throttle.offer(tray_text_idle().into(), start),
            TrayTextStep::Keep
        );

        assert_eq!(throttle.offer("A".into(), start), TrayTextStep::Show);
        let later = start + Duration::from_secs(5);
        assert_eq!(throttle.offer("A".into(), later), TrayTextStep::Keep);

        // A change that came back before its slot is dropped.
        assert_eq!(throttle.offer("B".into(), later), TrayTextStep::Show);
        let soon = later + Duration::from_millis(100);
        assert!(matches!(
            throttle.offer("A".into(), soon),
            TrayTextStep::Later(_)
        ));
        assert_eq!(throttle.offer("B".into(), soon), TrayTextStep::Keep);
        assert_eq!(
            throttle.timer_fired(later + TRAY_TEXT_MIN_INTERVAL),
            TrayTextStep::Keep
        );
        assert_eq!(throttle.shown(), "B");
    }

    #[test]
    fn a_timer_that_fires_early_waits_again() {
        let start = Instant::now();
        let mut throttle = TrayTextThrottle::<String>::default();
        throttle.offer("A".into(), start);
        throttle.offer("B".into(), start + Duration::from_millis(200));
        assert_eq!(
            throttle.timer_fired(start + Duration::from_millis(900)),
            TrayTextStep::Later(Duration::from_millis(100))
        );
        assert_eq!(throttle.shown(), "A");
    }

    #[test]
    fn the_tray_menu_gains_lines_only_while_there_is_something_to_say() {
        assert!(TrayMenuTop::for_state(tray_text_idle(), None).is_empty());
        assert_eq!(
            TrayMenuTop::for_state("Lasterm — 1 upload", None),
            TrayMenuTop {
                status: true,
                cancel: None
            }
        );
        assert_eq!(
            TrayMenuTop::for_state("Lasterm — quits when 1 upload finishes", Some(Ending::Quit)),
            TrayMenuTop {
                status: true,
                cancel: Some(Ending::Quit)
            }
        );
    }

    #[test]
    fn each_button_gives_its_answer_and_anything_else_cancels() {
        for ending in [Ending::Quit, Ending::Restart] {
            let question = question(ending, 2, 0, false, ENGLISH);
            assert!(question.message.starts_with("2 uploads in progress."));
            assert_eq!(
                answer_for_label(&question, question.resume_later),
                Answer::ResumeLater
            );
            assert_eq!(
                answer_for_label(&question, question.when_finished),
                Answer::WhenFinished
            );
            assert_eq!(answer_for_label(&question, question.cancel), Answer::Cancel);
            assert_eq!(answer_for_label(&question, ""), Answer::Cancel);
        }
        assert!(question(Ending::Quit, 1, 0, false, ENGLISH)
            .message
            .starts_with("1 upload in progress."));
    }

    // One upload is "it", several "them" (#874): "resume them" was said of one.
    #[test]
    fn the_question_says_it_of_one_upload_and_them_of_several() {
        assert_eq!(
            question(Ending::Quit, 1, 0, false, ENGLISH).message,
            "1 upload in progress.\n\nQuit now and resume it at the next start, or keep Lasterm \
             running hidden and quit once it ends."
        );
        assert_eq!(
            question(Ending::Quit, 2, 0, false, ENGLISH).message,
            "2 uploads in progress.\n\nQuit now and resume them at the next start, or keep \
             Lasterm running hidden and quit once they end."
        );
        assert_eq!(
            question(Ending::Restart, 1, 0, false, ENGLISH).message,
            "1 upload in progress.\n\nRestart now and resume it after the restart, or restart \
             once it ends."
        );
        assert_eq!(
            question(Ending::Restart, 2, 0, false, ENGLISH).message,
            "2 uploads in progress.\n\nRestart now and resume them after the restart, or \
             restart once they end."
        );
    }

    #[test]
    fn the_tray_text_counts_one_upload_and_several() {
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 0, 1, Some(10)), None),
            "Lasterm — 1 upload · 10 % · 1 failed"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(1, 0, 0, None), Some(Ending::Quit)),
            "Lasterm — quits when 1 upload finishes"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(2, 0, 0, None), Some(Ending::Restart)),
            "Lasterm — restarts when 2 uploads finish"
        );
        assert_eq!(
            tray_text_for("Lasterm", &report(2, 2, 0, None), None),
            "Lasterm — 2 waiting for an answer"
        );
    }

    // The uploads waiting may be all there are: "the other uploads" said there
    // were more.
    #[test]
    fn the_waiting_notice_counts_one_upload_and_several() {
        assert_eq!(
            waiting_notice(1, false, ENGLISH),
            "An upload is waiting for your answer. Lasterm will quit once it is answered and any \
             other uploads end."
        );
        assert_eq!(
            waiting_notice(2, false, ENGLISH),
            "2 uploads are waiting for your answer. Lasterm will quit once they are answered and \
             any other uploads end."
        );
    }

    // #1084. Mutation: the idle text left "Lasterm" on a dev build.
    #[test]
    fn the_idle_tray_text_is_the_build_channels_product_name() {
        // Written out for the channel these tests were built with.
        let name = if env!("LASTERM_BUILD_CHANNEL") == "release" {
            "Lasterm"
        } else {
            "Lasterm Dev"
        };
        assert_eq!(tray_text_idle(), name);
        assert_eq!(
            TrayTransferStatus::new(report(1, 0, 0, None), DownloadsReport::default(), None)
                .text(ENGLISH),
            format!("{name} — 1 upload")
        );
    }

    #[test]
    fn a_transfer_tray_report_and_its_queued_update_are_rendered_in_the_current_locale() {
        let start = Instant::now();
        let mut throttle = TrayTextThrottle::default();
        let status = TrayTransferStatus::new(
            report(2, 1, 0, Some(40)),
            DownloadsReport::default(),
            Some(Ending::Quit),
        );
        let updated = TrayTransferStatus::new(
            report(2, 1, 1, Some(50)),
            DownloadsReport::default(),
            Some(Ending::Quit),
        );
        assert_eq!(throttle.offer(status, start), TrayTextStep::Show);
        assert_eq!(
            throttle.offer(updated, start + Duration::from_millis(100)),
            TrayTextStep::Later(Duration::from_millis(900)),
        );
        let product = tray_text_idle();
        assert_eq!(
            throttle.shown().text("de"),
            format!("{product} — beendet nach 2 Uploads · 40 % · 1 wartet auf Antwort"),
        );
        assert_eq!(
            cancel_pending_label(Ending::Quit, "de"),
            "Geplantes Beenden abbrechen",
        );
        assert_eq!(
            throttle.timer_fired(start + TRAY_TEXT_MIN_INTERVAL),
            TrayTextStep::Show,
        );
        assert_eq!(
            throttle.shown().text("de"),
            format!("{product} — beendet nach 2 Uploads · 50 % · 1 wartet auf Antwort · 1 fehlgeschlagen"),
        );
    }

    #[test]
    fn the_longest_transfer_counts_fit_the_tooltip_in_every_locale() {
        let uploads = report(u32::MAX, u32::MAX - 1, u32::MAX, Some(100));
        for locale in [ENGLISH, "fr", "es", "de", "pt-BR", "ja", "zh-Hans"] {
            let text = localized_tray_text("Lasterm Dev", &uploads, Some(Ending::Restart), locale);
            assert!(
                text.encode_utf16().count() <= TRAY_TOOLTIP_MAX_UTF16,
                "{text}"
            );
            assert!(text.contains("4294967295"), "{text}");
        }
    }

    /// The quit question, the engine's own reports in the gate (#840).
    mod downloads_count_when_quitting {
        use super::*;
        use crate::download_engine::tests::{denied, Act, Bench, Op, Reply};
        use crate::download_engine::{Order, Status};

        /// One download, a file of two under way.
        fn downloading() -> (Bench, String) {
            let mut bench = Bench::new();
            bench.set(1, 7);
            for name in ["a", "b"] {
                bench.host_file(name, name.as_bytes(), "ms1");
                bench.hub.reply(name, [Reply::Hold(0)]);
            }
            let id = bench.start(&["a", "b"]);
            // Its size is known from the answer: the tray then gives a percentage.
            bench.until("the answer", |bench| {
                bench.view(&id).items[0].total == Some(1)
            });
            bench.engine.tick();
            (bench, id)
        }

        fn request(bench: &Bench, ending: Ending) -> Start {
            bench.gate.lock().unwrap().0.request(ending)
        }

        fn answer(bench: &Bench, answer: Answer) -> Step {
            bench.gate.lock().unwrap().0.answer(answer)
        }

        fn wait_for_the_end(bench: &Bench) {
            request(bench, Ending::Quit);
            let step = answer(bench, Answer::WhenFinished);
            assert!(matches!(step, Step::Wait { .. }), "{step:?}");
        }

        fn page_started(bench: &Bench) -> Step {
            bench.gate.lock().unwrap().0.page_started()
        }

        fn ended(bench: &Bench) -> bool {
            bench.engine.tick();
            let gate = bench.gate.lock().unwrap();
            gate.1.contains(&Step::End(Ending::Quit))
        }

        fn finish(bench: &Bench, id: &str) {
            bench.hub.release("a");
            bench.hub.release("b");
            bench.until_status(id, Status::Ended);
            // The gate hears of it just after the page can see it.
            bench.until("the report", |bench| {
                bench.gate.lock().unwrap().0.downloads().in_progress == 0
            });
        }

        fn tray(bench: &Bench) -> String {
            let gate = bench.gate.lock().unwrap();
            TrayTransferStatus::new(gate.0.uploads(), gate.0.downloads(), gate.0.pending())
                .text(ENGLISH)
        }

        #[test]
        fn one_download_is_named() {
            let (bench, _) = downloading();
            for ending in [Ending::Quit, Ending::Restart] {
                let start = request(&bench, ending);
                assert_eq!(
                    start,
                    Start::Ask {
                        in_progress: 0,
                        downloads: 1
                    }
                );
                answer(&bench, Answer::Cancel);
            }
            assert_eq!(
                question(Ending::Quit, 0, 1, false, ENGLISH).message,
                "In progress: 1 download.\n\nQuit now and resume at the next start, or keep \
                 Lasterm running hidden and quit once everything ends."
            );
            assert_eq!(
                question(Ending::Restart, 0, 1, false, ENGLISH).message,
                "In progress: 1 download.\n\nRestart now and resume after the restart, or \
                 restart once everything ends."
            );
            let name = tray_text_idle();
            assert_eq!(tray(&bench), format!("{name} — 1 download · 0 %"));
            wait_for_the_end(&bench);
            assert_eq!(
                tray(&bench),
                format!("{name} — quits after 1 download · 0 %")
            );
        }

        #[test]
        fn with_uploads_both_are_named() {
            let (bench, _) = downloading();
            bench.gate.lock().unwrap().0.report(1, running(2));
            assert_eq!(
                request(&bench, Ending::Quit),
                Start::Ask {
                    in_progress: 2,
                    downloads: 1
                }
            );
            let asked = question(Ending::Quit, 2, 1, false, ENGLISH).message;
            assert!(
                asked.starts_with("In progress: 2 uploads and 1 download.\n"),
                "{asked}"
            );
            let name = tray_text_idle();
            assert_eq!(tray(&bench), format!("{name} — 2 uploads and 1 download"));
        }

        #[test]
        fn a_paused_one_asks_nothing() {
            let (bench, id) = downloading();
            bench.order(&id, Order::PauseNow);
            bench.until_status(&id, Status::Paused);
            bench.engine.tick();
            assert_eq!(request(&bench, Ending::Quit), Start::Proceed);
            assert_eq!(tray(&bench), tray_text_idle());
        }

        #[test]
        fn one_waiting_for_its_host_is_told_as_waiting() {
            let bench = Bench::new();
            bench.host_file("a", b"a", "ms1");
            bench
                .hub
                .always(Some(Reply::Refuse(409, "HOST_NOT_CONNECTED")));
            let id = bench.start(&["a"]);
            bench.until_status(&id, Status::Waiting);
            bench.engine.tick();
            told_as_waiting(&bench);
        }

        fn told_as_waiting(bench: &Bench) {
            let name = tray_text_idle();
            assert_eq!(tray(bench), format!("{name} — 1 download · 1 waiting"));
            request(bench, Ending::Quit);
            assert_eq!(
                answer(bench, Answer::WhenFinished),
                Step::Wait {
                    ending: Ending::Quit,
                    notify: Some(1)
                }
            );
            assert_eq!(
                waiting_notice(1, true, ENGLISH),
                "Transfers waiting for your answer or for their host: 1. Lasterm will quit once \
                 everything in progress ends."
            );
            // The page asks its questions again after a reload: the quit waits.
            assert_eq!(page_started(bench), Step::Nothing);
            assert!(!ended(bench));
        }

        #[test]
        fn one_with_only_answers_left_is_told_as_waiting() {
            let bench = Bench::new();
            bench.host_file("a", b"a", "ms1");
            bench.write("a", b"mine");
            let id = bench.start_counted(&["a"], None);
            bench.until_status(&id, Status::Asking);
            bench.engine.tick();
            told_as_waiting(&bench);
            bench.answer(&id, &[0], crate::download_record::Answer::Skip);
            bench.until_status(&id, Status::Ended);
            assert!(ended(&bench));
        }

        #[test]
        fn resume_later_starts_no_other_file() {
            let (mut bench, id) = downloading();
            request(&bench, Ending::Quit);
            assert_eq!(answer(&bench, Answer::ResumeLater), Step::End(Ending::Quit));
            bench.engine.interrupt_all();
            bench.hub.release("a");
            bench.until_still();
            bench.advance(Duration::from_secs(60));
            assert_eq!(bench.hub.asked(), ["a"]);
            assert_eq!(bench.status(&id), Status::Interrupted);
            bench.restart();
            assert_eq!(bench.status(&id), Status::Interrupted);
        }

        #[test]
        fn a_reload_ends_a_waiting_quit_without_a_download() {
            let (bench, id) = downloading();
            bench.gate.lock().unwrap().0.report(1, running(1));
            wait_for_the_end(&bench);
            finish(&bench, &id);
            assert!(!ended(&bench));
            assert_eq!(page_started(&bench), Step::End(Ending::Quit));
        }

        #[test]
        fn a_reload_with_a_download_waits_for_it() {
            let (bench, id) = downloading();
            bench.gate.lock().unwrap().0.report(1, running(1));
            wait_for_the_end(&bench);
            assert_eq!(page_started(&bench), Step::Nothing);
            assert!(!ended(&bench));
            finish(&bench, &id);
            assert!(ended(&bench));
        }

        #[test]
        fn a_reload_with_both_waits_for_the_upload_the_new_page_reports() {
            let (bench, id) = downloading();
            wait_for_the_end(&bench);
            page_started(&bench);
            bench.gate.lock().unwrap().0.report(1, running(1));
            finish(&bench, &id);
            assert!(!ended(&bench));
            let step = bench.gate.lock().unwrap().0.report(2, running(0));
            assert_eq!(step, Step::End(Ending::Quit));
        }

        #[test]
        fn a_record_that_cannot_be_written_is_said() {
            let (bench, _) = downloading();
            assert!(!bench.engine.progress_at_risk());
            bench.disk.hook(|op, _| match op {
                Op::Record(_) => Act::Fail(denied()),
                _ => Act::Go,
            });
            assert!(bench.engine.progress_at_risk());
            let asked = question(Ending::Quit, 0, 1, true, ENGLISH).message;
            assert!(
                asked.ends_with(
                    "\n\nLasterm cannot save the state of the downloads now: their last progress \
                     may be lost."
                ),
                "{asked}"
            );
        }
    }
}
