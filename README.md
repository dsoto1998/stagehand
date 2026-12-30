# Stagehand

A rehearsal tool for musicians, for playing along with recordings on Windows.

Import your songs, change the key or speed, loop the hard part, run your guitar through your own VST3 plugins, and rehearse to a click that follows the real recording. Your music stays on your computer: no account, no uploads. The only thing it looks up online is missing album artwork, by artist and album name.

## Features

- **Library**: WAV, MP3, FLAC, OGG/Opus and AIFF, with artists, albums, playlists, search and artwork
- **Key and speed**: ±12 semitones plus fine tuning in cents, and speed without changing pitch
- **Loop regions** with draggable handles
- **Even volume** across songs (loudness normalization)
- **Metronome**: tap tempo, time signatures, subdivisions, accents, your own click sounds
- **Click tracks**: finds the beats in a recording and builds a click that follows it, tempo drift included
- **Perform mode**: count-off, click, optional spoken count (using your own recordings), and songs that flow into each other
- **Live guitar input** through a chain of VST3 plugins, over WASAPI or ASIO
- **MIDI clock out** to keep pedals and modelers in tempo
- **Chord charts**: attach a PDF or write ChordPro
- **Guitar stem control** (experimental, needs extra setup): turn the recorded guitar down or off

## Build it yourself

Windows 10 or 11, 64-bit. You need:

1. [Node.js](https://nodejs.org/) 20 or newer
2. [Rust](https://rustup.rs/) (stable)
3. [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with "Desktop development with C++"
4. [LLVM](https://releases.llvm.org/), installed to `C:\Program Files\LLVM`
5. The [ASIO SDK](https://www.steinberg.net/developers/) from Steinberg, unzipped anywhere. It is not included in this repository.

Then, in an "x64 Native Tools Command Prompt for VS":

```bat
set CPAL_ASIO_DIR=C:\path\to\asiosdk
set LIBCLANG_PATH=C:\Program Files\LLVM\bin
npm install
npm run tauri:dev
```

`npm run tauri:build` makes an installer in `src-tauri/target/release/bundle/`.

**Click tracks** need a separate Python helper. Everything else works without it. Setup is in [sidecar/README.md](sidecar/README.md).

### Tests

```bash
npm test
cd src-tauri && cargo test --lib
```

## How it's put together

| Folder | What's in it |
|---|---|
| `renderer/` | The interface: plain HTML, CSS and JavaScript modules, no framework or bundler |
| `src-tauri/` | The Rust side: playback, pitch and speed, live input, VST3 hosting, MIDI |
| `sidecar/` | Python helpers for beat detection and guitar stems |
| `tests/` | JavaScript unit tests |

[CLAUDE.md](CLAUDE.md) has the detailed architecture notes. It is written for AI coding assistants, but is useful to people too.

## Contributing

Forks, issues and pull requests are welcome. Please run the tests before opening a pull request. Contributions are accepted under the same license as the project.

## License

Copyright (C) 2026 David Soto

Stagehand is free software under the [GNU General Public License, version 3](LICENSE). You can use, study, change and share it. If you share a changed version, you must share its source code under the same license. It comes with no warranty.

It includes and uses work by others: see [THIRD_PARTY.md](THIRD_PARTY.md).

ASIO is a trademark and software of Steinberg Media Technologies GmbH. VST is a trademark of Steinberg Media Technologies GmbH. This project is not affiliated with or endorsed by Steinberg.
