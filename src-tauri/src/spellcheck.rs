//! Spell checking of what the user types in the chat, on the operating
//! system's own checker: Windows' Spell Checking API, macOS' NSSpellChecker,
//! enchant on Linux (WebKitGTK already depends on it; loaded at runtime, so the
//! app starts without it). The webviews' built-in checking can neither be told
//! a language nor asked for suggestions by our own context menu, so the page
//! draws the underlines itself (src/spellcheck/) and only asks here.
//!
//! Words come one by one, already split by the page. A word is wrong when every
//! chosen language refuses it, as in a browser with more languages on.

use tauri::AppHandle;

const MAX_WORDS: usize = 4000;
const MAX_WORD_CHARS: usize = 64;
const MAX_SUGGESTIONS: usize = 5;

/// What each platform's checker answers. `lang` is one of `languages()`.
trait Checker {
    fn languages(&mut self) -> Vec<String>;
    /// `true` also when the checker failed: never underline on a doubt.
    fn check(&mut self, lang: &str, word: &str) -> bool;
    fn suggest(&mut self, lang: &str, word: &str) -> Vec<String>;
    fn add(&mut self, lang: &str, word: &str) -> Result<(), String>;
}

/// `word`, or its parts around an elision ("dell'errore", "un po'"), pass `check`.
fn word_ok(word: &str, mut check: impl FnMut(&str) -> bool) -> bool {
    if check(word) {
        return true;
    }
    let bare = word.trim_end_matches('\'');
    if bare.is_empty() || (bare != word && check(bare)) {
        return true;
    }
    let Some((head, tail)) = bare.rsplit_once('\'') else { return false };
    tail.chars().count() > 1 && check(tail) && (check(&format!("{head}'")) || check(head))
}

fn suggestions(engine: &mut impl Checker, word: &str, langs: &[String]) -> Vec<String> {
    let lists: Vec<Vec<String>> = langs
        .iter()
        .map(|lang| {
            let whole = engine.suggest(lang, word);
            if !whole.is_empty() {
                return whole;
            }
            // Nothing for "dell'erore" as a whole: correct what follows the apostrophe.
            match word.rsplit_once('\'') {
                Some((head, tail)) if !tail.is_empty() => engine.suggest(lang, tail).into_iter().map(|s| format!("{head}'{s}")).collect(),
                _ => whole,
            }
        })
        .collect();
    // One from each language in turn, so the first doesn't crowd out the others.
    let mut out: Vec<String> = Vec::new();
    for i in 0..lists.iter().map(Vec::len).max().unwrap_or(0) {
        for s in lists.iter().filter_map(|l| l.get(i)) {
            if out.len() < MAX_SUGGESTIONS && s != word && !out.contains(s) {
                out.push(s.clone());
            }
        }
    }
    out
}

#[cfg(windows)]
mod platform {
    use std::collections::HashMap;
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::S_OK;
    use windows::Win32::Globalization::{ISpellChecker, ISpellCheckerFactory, SpellCheckerFactory};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, IEnumString, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};

    /// Lives on its own thread (`on_engine`), which owns the COM apartment.
    pub struct Engine {
        checkers: HashMap<String, ISpellChecker>,
    }

    fn strings(list: IEnumString) -> Vec<String> {
        let mut out = Vec::new();
        loop {
            let mut item = [PWSTR::null()];
            // SAFETY: a one-element buffer; each returned string is ours to free.
            unsafe {
                if list.Next(&mut item, None) != S_OK || item[0].is_null() {
                    return out;
                }
                if let Ok(s) = item[0].to_string() {
                    out.push(s);
                }
                CoTaskMemFree(Some(item[0].0 as *const _));
            }
        }
    }

    fn factory() -> windows::core::Result<ISpellCheckerFactory> {
        // SAFETY: COM is initialized on this thread (`Engine::new`).
        unsafe { CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER) }
    }

    impl Engine {
        pub fn new() -> Self {
            // SAFETY: first COM call of a thread of our own, which never ends.
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Engine { checkers: HashMap::new() }
        }

        /// Runs `f` on the language's checker. A failure drops it (its host
        /// process may be gone) and tries once more on a new one.
        fn with<T>(&mut self, lang: &str, f: impl Fn(&ISpellChecker) -> windows::core::Result<T>) -> windows::core::Result<T> {
            if let Some(checker) = self.checkers.get(lang) {
                if let Ok(v) = f(checker) {
                    return Ok(v);
                }
                self.checkers.remove(lang);
            }
            // SAFETY: plain COM call with a string that outlives it.
            let checker = unsafe { factory()?.CreateSpellChecker(&HSTRING::from(lang))? };
            let v = f(&checker)?;
            self.checkers.insert(lang.to_string(), checker);
            Ok(v)
        }
    }

    // SAFETY (all calls): live interfaces, used on the thread that made them.
    impl super::Checker for Engine {
        fn languages(&mut self) -> Vec<String> {
            factory().and_then(|f| unsafe { f.SupportedLanguages() }).map(strings).unwrap_or_default()
        }

        fn check(&mut self, lang: &str, word: &str) -> bool {
            let word = HSTRING::from(word);
            self.with(lang, |c| unsafe {
                let errors = c.Check(&word)?;
                let mut error = None;
                Ok(errors.Next(&mut error) != S_OK || error.is_none())
            })
            .unwrap_or(true)
        }

        fn suggest(&mut self, lang: &str, word: &str) -> Vec<String> {
            let word = HSTRING::from(word);
            self.with(lang, |c| unsafe { c.Suggest(&word) }).map(strings).unwrap_or_default()
        }

        fn add(&mut self, lang: &str, word: &str) -> Result<(), String> {
            let word = HSTRING::from(word);
            self.with(lang, |c| unsafe { c.Add(&word) }).map_err(|e| e.to_string())
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::{NSArray, NSRange, NSString};

    /// The app-wide NSSpellChecker; only used on the main thread (`on_engine`).
    pub struct Engine;

    fn shared() -> Option<Retained<AnyObject>> {
        // SAFETY: class method returning the shared instance.
        unsafe { msg_send![class!(NSSpellChecker), sharedSpellChecker] }
    }

    fn strings(list: Option<Retained<NSArray<NSString>>>) -> Vec<String> {
        list.map(|l| l.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
    }

    /// The page speaks "it-IT", macOS "it_IT".
    fn native(lang: &str) -> Retained<NSString> {
        NSString::from_str(&lang.replace('-', "_"))
    }

    // SAFETY (all calls): documented NSSpellChecker selectors with their types, on the main thread.
    impl super::Checker for Engine {
        fn languages(&mut self) -> Vec<String> {
            let Some(checker) = shared() else { return Vec::new() };
            strings(unsafe { msg_send![&*checker, availableLanguages] }).into_iter().map(|l| l.replace('_', "-")).collect()
        }

        fn check(&mut self, lang: &str, word: &str) -> bool {
            let Some(checker) = shared() else { return true };
            let (text, lang) = (NSString::from_str(word), native(lang));
            let count: *mut isize = std::ptr::null_mut();
            let wrong: NSRange = unsafe {
                msg_send![&*checker, checkSpellingOfString: &*text, startingAt: 0isize, language: &*lang, wrap: false, inSpellDocumentWithTag: 0isize, wordCount: count]
            };
            wrong.length == 0
        }

        fn suggest(&mut self, lang: &str, word: &str) -> Vec<String> {
            let Some(checker) = shared() else { return Vec::new() };
            let (text, lang) = (NSString::from_str(word), native(lang));
            let range = NSRange::new(0, word.encode_utf16().count());
            strings(unsafe { msg_send![&*checker, guessesForWordRange: range, inString: &*text, language: &*lang, inSpellDocumentWithTag: 0isize] })
        }

        fn add(&mut self, _lang: &str, word: &str) -> Result<(), String> {
            let checker = shared().ok_or("spell checker unavailable")?;
            let text = NSString::from_str(word);
            unsafe {
                let () = msg_send![&*checker, learnWord: &*text];
            }
            Ok(())
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::collections::HashMap;
    use std::ffi::{c_char, c_int, c_void, CStr, CString};

    type Ptr = *mut c_void;
    type Describe = unsafe extern "C" fn(*const c_char, *const c_char, *const c_char, *const c_char, Ptr);

    /// The part of enchant 2's C API used here.
    struct Api {
        request_dict: unsafe extern "C" fn(Ptr, *const c_char) -> Ptr,
        list_dicts: unsafe extern "C" fn(Ptr, Describe, Ptr),
        check: unsafe extern "C" fn(Ptr, *const c_char, isize) -> c_int,
        suggest: unsafe extern "C" fn(Ptr, *const c_char, isize, *mut usize) -> *mut *mut c_char,
        free_list: unsafe extern "C" fn(Ptr, *mut *mut c_char),
        add: unsafe extern "C" fn(Ptr, *const c_char, isize),
        broker: Ptr,
    }

    /// Lives on its own thread (`on_engine`): enchant is not thread-safe.
    pub struct Engine {
        api: Option<Api>,
        /// Null when enchant has no dictionary for the language.
        dicts: HashMap<String, Ptr>,
    }

    fn load() -> Option<Api> {
        // SAFETY: symbols cast to the signatures in enchant.h; the library is never unloaded.
        unsafe {
            let lib = libc::dlopen(c"libenchant-2.so.2".as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            if lib.is_null() {
                return None;
            }
            let sym = |name: &CStr| Some(libc::dlsym(lib, name.as_ptr())).filter(|p| !p.is_null());
            let init: unsafe extern "C" fn() -> Ptr = std::mem::transmute(sym(c"enchant_broker_init")?);
            Some(Api {
                request_dict: std::mem::transmute(sym(c"enchant_broker_request_dict")?),
                list_dicts: std::mem::transmute(sym(c"enchant_broker_list_dicts")?),
                check: std::mem::transmute(sym(c"enchant_dict_check")?),
                suggest: std::mem::transmute(sym(c"enchant_dict_suggest")?),
                free_list: std::mem::transmute(sym(c"enchant_dict_free_string_list")?),
                add: std::mem::transmute(sym(c"enchant_dict_add")?),
                broker: Some(init()).filter(|b| !b.is_null())?,
            })
        }
    }

    unsafe extern "C" fn collect(lang: *const c_char, _: *const c_char, _: *const c_char, _: *const c_char, out: Ptr) {
        // SAFETY: `out` is the Vec `languages` passes, alive during the call.
        unsafe { (*out.cast::<Vec<String>>()).push(CStr::from_ptr(lang).to_string_lossy().replace('_', "-")) };
    }

    impl Engine {
        pub fn new() -> Self {
            Engine { api: load(), dicts: HashMap::new() }
        }

        fn dict(&mut self, lang: &str) -> Option<(&Api, Ptr)> {
            let api = self.api.as_ref()?;
            let dict = *self.dicts.entry(lang.to_string()).or_insert_with(|| {
                // The page speaks "it-IT", enchant "it_IT".
                let Ok(tag) = CString::new(lang.replace('-', "_")) else { return std::ptr::null_mut() };
                // SAFETY: live broker and string.
                unsafe { (api.request_dict)(api.broker, tag.as_ptr()) }
            });
            (!dict.is_null()).then_some((api, dict))
        }
    }

    // SAFETY (all calls): live dictionary, strings passed with their byte length.
    impl super::Checker for Engine {
        fn languages(&mut self) -> Vec<String> {
            let Some(api) = &self.api else { return Vec::new() };
            let mut out: Vec<String> = Vec::new();
            unsafe { (api.list_dicts)(api.broker, collect, (&raw mut out).cast()) };
            out
        }

        fn check(&mut self, lang: &str, word: &str) -> bool {
            let Some((api, dict)) = self.dict(lang) else { return true };
            // 0 right, positive wrong, negative failed.
            unsafe { (api.check)(dict, word.as_ptr().cast(), word.len() as isize) <= 0 }
        }

        fn suggest(&mut self, lang: &str, word: &str) -> Vec<String> {
            let Some((api, dict)) = self.dict(lang) else { return Vec::new() };
            unsafe {
                let mut n = 0usize;
                let list = (api.suggest)(dict, word.as_ptr().cast(), word.len() as isize, &mut n);
                if list.is_null() {
                    return Vec::new();
                }
                let out = (0..n).map(|i| CStr::from_ptr(*list.add(i)).to_string_lossy().into_owned()).collect();
                (api.free_list)(dict, list);
                out
            }
        }

        fn add(&mut self, lang: &str, word: &str) -> Result<(), String> {
            let (api, dict) = self.dict(lang).ok_or("no dictionary")?;
            unsafe { (api.add)(dict, word.as_ptr().cast(), word.len() as isize) };
            Ok(())
        }
    }
}

use platform::Engine;

/// Runs `f` where the checker lives and waits for it: call from a blocking thread.
#[cfg(not(target_os = "macos"))]
fn on_engine<T: Send + 'static>(_app: &AppHandle, f: impl FnOnce(&mut Engine) -> T + Send + 'static) -> Result<T, String> {
    use std::sync::{mpsc, LazyLock, Mutex};
    type Job = Box<dyn FnOnce(&mut Engine) + Send>;
    static JOBS: LazyLock<Mutex<mpsc::Sender<Job>>> = LazyLock::new(|| {
        let (tx, rx) = mpsc::channel::<Job>();
        let _ = std::thread::Builder::new().name("spellcheck".into()).spawn(move || {
            let mut engine = Engine::new();
            for job in rx {
                job(&mut engine);
            }
        });
        Mutex::new(tx)
    });
    let (tx, rx) = mpsc::channel();
    let job: Job = Box::new(move |engine| drop(tx.send(f(engine))));
    JOBS.lock().map_err(|e| e.to_string())?.send(job).map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn on_engine<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(&mut Engine) -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || drop(tx.send(f(&mut Engine)))).map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())
}

/// Languages the system can check, as "it-IT" tags. Empty: no checker here.
#[tauri::command]
pub async fn spell_languages(app: AppHandle) -> Result<Vec<String>, String> {
    crate::blocking(move || {
        let mut langs = on_engine(&app, |e| e.languages())?;
        langs.sort();
        langs.dedup();
        Ok(langs)
    })
    .await
}

/// The wrong ones among `words`.
#[tauri::command]
pub async fn spell_check(app: AppHandle, words: Vec<String>, langs: Vec<String>) -> Result<Vec<String>, String> {
    crate::blocking(move || {
        on_engine(&app, move |e| {
            words
                .into_iter()
                .take(MAX_WORDS)
                .filter(|w| w.chars().count() <= MAX_WORD_CHARS && !langs.is_empty() && !langs.iter().any(|l| word_ok(w, |part| e.check(l, part))))
                .collect()
        })
    })
    .await
}

#[tauri::command]
pub async fn spell_suggest(app: AppHandle, word: String, langs: Vec<String>) -> Result<Vec<String>, String> {
    crate::blocking(move || on_engine(&app, move |e| suggestions(e, &word, &langs))).await
}

/// Teaches the system's personal dictionary a word (other apps see it too).
#[tauri::command]
pub async fn spell_add(app: AppHandle, word: String, lang: String) -> Result<(), String> {
    crate::blocking(move || on_engine(&app, move |e| e.add(&lang, &word))?).await
}

/// Windows checks only the languages installed in its settings: opens that page.
#[tauri::command]
pub async fn spell_open_language_settings() -> Result<(), String> {
    #[cfg(windows)]
    return crate::blocking(|| tauri_plugin_opener::open_url("ms-settings:regionlanguage", None::<&str>).map_err(|e| e.to_string())).await;
    #[cfg(not(windows))]
    Err("unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elisions_are_checked_by_parts() {
        let known = |w: &str| ["errore", "dell'", "po'", "casa"].contains(&w);
        assert!(word_ok("casa", known));
        assert!(word_ok("dell'errore", known));
        assert!(word_ok("po'", known));
        assert!(word_ok("casa'", known));
        assert!(!word_ok("dell'erore", known));
        assert!(!word_ok("xyz'errore", known));
        assert!(!word_ok("erore", known));
    }

    struct Fake;
    impl Checker for Fake {
        fn languages(&mut self) -> Vec<String> {
            vec![]
        }
        fn check(&mut self, _: &str, _: &str) -> bool {
            false
        }
        fn suggest(&mut self, lang: &str, word: &str) -> Vec<String> {
            match (lang, word) {
                ("it", "erore") => vec!["errore".into(), "orrore".into()],
                ("en", "erore") => vec!["errore".into(), "error".into()],
                _ => vec![],
            }
        }
        fn add(&mut self, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn suggestions_mix_languages_and_keep_the_elision() {
        let both = ["it".to_string(), "en".to_string()];
        assert_eq!(suggestions(&mut Fake, "erore", &both), ["errore", "orrore", "error"]);
        assert_eq!(suggestions(&mut Fake, "l'erore", &both[..1]), ["l'errore", "l'orrore"]);
    }

    /// On the real Windows checker, in whichever of the two languages the machine has.
    #[cfg(windows)]
    #[test]
    fn the_system_checker_answers() {
        let mut engine = Engine::new();
        let langs = engine.languages();
        let samples: [(&str, &[&str], &str, &str); 2] = [
            ("it-IT", &["errore", "l'errore", "dell'applicazione", "un'altra", "po'", "perché", "c'è"], "corezione", "correzione"),
            ("en-US", &["mistake", "don't", "user's"], "mistaek", "mistake"),
        ];
        for (lang, right, wrong, fixed) in samples {
            if !langs.iter().any(|l| l == lang) {
                continue;
            }
            for word in right {
                assert!(word_ok(word, |w| engine.check(lang, w)), "{word} refused");
            }
            assert!(!word_ok(wrong, |w| engine.check(lang, w)), "{wrong} accepted");
            assert!(suggestions(&mut engine, wrong, &[lang.to_string()]).iter().any(|s| s == fixed));
        }
    }
}
