# Mobile Vision Test Agent

A closed-loop mobile GUI test agent for Android (ADB, UIAutomator) and iOS (simctl, idb). It runs plain-English
test cases as an observe–decide–act loop: each step sends a screenshot and the accessibility element tree to a
vision-language model (Claude or Gemini), validates the returned action against a decision contract and the test's
numbered steps, executes it, and waits for the screen to settle. Runs end with an LLM-as-judge check of the final
screen, and passing runs are recorded for replay, with model calls skipped for steps that still match.

![How the agent works](architecture.svg)

## Demos

- [Android: search and verify on Google Maps](android_run.mp4)
- [iOS: search and verify on Apple Maps](iOS_run.mp4)

## Prerequisites

- Node.js 22.18 or later
- `ANTHROPIC_API_KEY` set in the environment (`GEMINI_API_KEY` as well, for `--provider gemini` or `--tap-check`)
- **Android:** `adb`, on macOS or Linux
- **iOS:** Xcode and `idb`, on macOS only

No additional packages need to be installed. Run all commands from the `agent/` directory.

## Android

```bash
emulator -avd <avd-name>
node src/cli.ts --platform android --check
node src/cli.ts --platform android --provider claude \
  --app-id com.google.android.apps.maps \
  --test tests/android/android-maps.txt
```

## iOS

```bash
xcrun simctl boot "<simulator-name>"
idb_companion --udid <UDID>
node src/cli.ts --platform ios --check
node src/cli.ts --platform ios --provider claude \
  --app-id com.apple.Maps \
  --test tests/ios/ios-maps.txt
```

Start the emulator or simulator before running `--check`, which verifies the tools and the device connection.

## Options

Either `--test <file>` or a quoted prompt is required. All other options are optional.

| Option | Description |
|---|---|
| `--platform android\|ios` | Target platform. Defaults to `android`. |
| `--app-path <file>` | App build to install before the run. If omitted, the app already on the device is used. |
| `--app-id <id>` | App to launch, identified by package name (Android) or bundle ID (iOS). |
| `--provider claude\|gemini` | Vision model provider. Specify it explicitly in CI. |
| `--no-captures` | Disable saving screenshots, for tests that handle credentials or personal data. |

For the full list of options, run `node src/cli.ts --help`.

## Output

Each run writes to `runs/<timestamp>/`, which contains screenshots, `audit.jsonl`, `result.json`, and `flow.html`,
a step-by-step report.

## Tests

```bash
cd agent && npm test
```

The unit test suite uses a simulated device and a scripted model, so it requires no emulator, simulator, or API key.

For architecture details, see [agent/ARCHITECTURE.md](agent/ARCHITECTURE.md).
