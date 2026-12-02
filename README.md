# Telos Diary

An Android and web school diary for timetables, homework, and grades. Use the class diary as a guest, or connect Gosuslugi to see your personal grades.

[Download for Android and read the setup guide](https://diary.telos-spark.com/android)

## About this project

All the code for this app was written using LLMs inside the Telos harness. The design aesthetic, core ideas, and architecture were devised by me, m13rix. This app was vibe-coded with care. Sorry in advance if the code is sloppy.

## Run locally

The server needs Node.js 24+ and uses SQLite. These commands start a local server with an isolated database and no real school data:

```sh
cd candidate3
npm ci
TD_DB="$PWD/var/local.db" TD_PORT=7804 npm start
```

To run the server and browser regression tests, run `npm run browser:install` followed by `npm test` in `candidate3`. Production sign-in is not required for the tests.

For Android, install JDK 17, Android SDK Platform 34, and Gradle 8.10. Set `ANDROID_HOME` to your SDK, then run `gradle assembleDebug testDebugUnitTest` in `candidate_convergent/android`. The debug build defaults to `http://10.0.2.2:7804` for the emulator. Signed releases use a separate signing key; it is not part of this repository.

- `candidate_convergent/android`: native Android app.
- `candidate_convergent/core`: Java diary core and wire client.
- `candidate3`: HTTP server, browser UI, and regression tests.

Source code is MIT licensed. Third-party assets retain their licenses and notices; product names and brand marks are not licensed as trademarks.
