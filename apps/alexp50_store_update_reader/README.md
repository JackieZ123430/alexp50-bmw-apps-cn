# Store Update Reader

Full-screen iDrive 7 dashboard for updates to installed apps and tools. **Check now** asks the local MGU Store updater to refresh the repos and channels it already follows. **Sources** shows which catalogs were checked. On **Updates**, swipe the list or turn the iDrive controller with the scrollbar focused, then select an app to read its notes. **Previous app** and **Next app** also move the selection one row at a time.

The app reads the Store’s local socket without credentials. It shows matching published GitHub releases newer than the installed version, through the version offered by the Store, newest first. **Previous notes** and **Next notes** move between versions and parts of longer notes. The head unit needs an internet connection. If the history lookup fails, the app keeps any releases it found, tries the public page for the exact target release when needed, and marks the history incomplete. Private releases, non-GitHub sources and unversioned branch updates may not have notes available.

To build and test from the repo root:

```powershell
node --test tests/store_update_reader.test.js
python kit/tools/build.py alexp50_store_update_reader
```

The `dist/alexp50_store_update_reader@0.1.2.tgz` source package uses MGU Deploy’s on-unit SDK linking. It contains no BMW SDK. The app uses the existing iDrive 7 renderer and controller gate. No install or update action is exposed by the app.
