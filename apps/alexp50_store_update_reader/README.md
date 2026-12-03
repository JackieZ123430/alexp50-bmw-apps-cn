# Store Update Reader

Full-screen iDrive 7 dashboard for updates to installed apps and tools. **Check now** asks the local MGU Store updater to refresh the repos and channels it already follows. **Sources** shows which catalogs were checked. **Updates** uses the Store’s installed version and selected origin. Tap a row or use **Next update**, then **More notes** for longer releases.

The app reads the Store’s local socket without credentials. It looks up published GitHub release text by component and target version, and identifies missing notes, unresolved branch revisions and network failures separately. The app uses the DNS servers supplied by mgu-uplink. If GitHub’s API fails, it tries the public page for the exact component release. The head unit needs an internet connection to fetch notes. Private releases and non-GitHub catalogs can still contribute updates through the Store, but their notes may be unavailable to this app.

To build and test from the repo root:

```powershell
node --test tests/store_update_reader.test.js
python kit/tools/build.py alexp50_store_update_reader
```

The `dist/alexp50_store_update_reader@0.1.1.tgz` source package uses MGU Deploy’s on-unit SDK linking. It contains no BMW SDK. The app uses the existing iDrive 7 renderer and controller gate. No install or update action is exposed by the app.
