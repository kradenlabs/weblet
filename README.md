# Weblet

A small, quiet browser for Windows. Neutral surfaces, compact chrome, and a new
tab page that asks nothing of you.

Weblet is built with **Rust**, **Tauri v2**, and plain HTML/CSS/JS. It is not a
fork of Drift; the chrome and new tab page are original, while the quiet design
language and the approach of using Tauri child webviews for real sites are
inspired by [Drift](https://github.com/mipsofc/drift).

## What you get

- **Real tabs with real pages.** Each tab is a native WebView2 child webview, so
  sites cannot be frame-busted or blocked by `X-Frame-Options`.
- **Quiet chrome.** A single graphite bar, a left rail of tabs, one calm address
  field, and window controls drawn by the app.
- **A calm new tab page.** A small date and time line, a short greeting, a
  borderless search field, and compact shortcut pills with real favicons. Light
  and dark themes follow the system until you choose one.
- **Settings.** Open the menu or press `Ctrl+,` to choose a theme, set a new-tab
  background, manage unpacked extensions, or style Weblet with CSS.
- **Accurate history.** Back and forward state comes from WebView2 itself,
  including redirects and in-page navigation.
- **A real browsing profile.** Cookies and logins persist in a local WebView2
  profile.
- **Session restore.** Tabs and titles come back the next time you open Weblet.
- **Keyboard shortcuts** that also work while a page has focus:
  `Ctrl+T`, `Ctrl+W`, `Ctrl+L`, `Ctrl+R`, `Ctrl+Tab`, `Ctrl+1…9`,
  `Alt+←`, `Alt+→`.

## Build

Install [Rust](https://www.rust-lang.org/tools/install), [Node.js](https://nodejs.org/),
and the [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/)
(WebView2 is already present on current Windows).

```powershell
npm install
npm run dev
```

For a release build:

```powershell
npm run build
```

The executable lands at `src-tauri/target/release/weblet.exe`. The NSIS
installer is written to `src-tauri/target/release/bundle/nsis/`.

You can also skip the CLI entirely for a local binary:

```powershell
cd src-tauri
cargo run --release
```

## How it works

```
ui/                 the browser chrome (no bundler, no framework)
  index.html        tabs, address bar, new tab page, menu, dialogs
  styles.css        the graphite frame, rail, and new tab page, light + dark
  app.js            tab state, session restore, shortcuts, chrome events
  settings.js       appearance preferences and extension controls

src-tauri/
  src/main.rs       child webviews, navigation, history reporting, shaping
  src/extensions.rs WebView2 browsing profile extension manager
  build.rs          generates permissions for the app commands
  capabilities/     only the `main` chrome webview is trusted
  tauri.conf.json   window and security policy
```

The window's own webview is the chrome. When you open a site, `show_page`
creates a Tauri child webview at the content rectangle. The chrome webview sends
and receives small JSON events; website webviews have **no capabilities**, so
remote pages cannot call application commands.

Only `http` and `https` addresses are allowed. Typed text without a scheme is
treated as a host when it looks like one, and as a DuckDuckGo search otherwise.

## Notes

- Weblet targets Windows and WebView2. The Windows-only polish (rounded page
  corners and page-focused keyboard shortcuts) is behind `cfg(windows)`; the
  core Tauri code is portable in principle, but it has only been exercised on
  Windows.
- WebView2 loads extensions from their unpacked folders. Keep those folders in
  place after installation. Extensions that require a toolbar popup have limited
  functionality in Weblet.
- Custom CSS applies to Weblet’s interface. Press `Ctrl+,` to open Settings with
  custom CSS paused, then choose **Custom CSS → Reset** to clear it.

## Credits

Weblet's interface takes cues from **[Drift](https://github.com/mipsofc/drift)**
by **Mips** (`mipsofc`): a quiet desktop browser with dense chrome, restrained
surfaces, and a calm new tab page. Thank you, Mips. Weblet is an independent
project and shares no code with Drift.

## License

MIT. See [LICENSE](LICENSE).
