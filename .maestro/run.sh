#!/bin/sh
# Builds the app, installs it on the booted simulator, puts ticket.pdf in Files, runs every flow.
# Screenshots land in .maestro/out/. Needs Node 24 (Capacitor) and Maestro.
set -e
cd "$(dirname "$0")/.."
npm run build && npx cap sync ios
xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination "id=$(xcrun simctl list devices booted | grep -oE '[0-9A-F-]{36}' | head -1)" -derivedDataPath .maestro/build build -quiet
xcrun simctl install booted .maestro/build/Build/Products/Debug-iphonesimulator/App.app
files=$(xcrun simctl getenv booted SIMULATOR_SHARED_RESOURCES_DIRECTORY)/Containers/Shared/AppGroup
for g in "$files"/*/; do
  plutil -p "$g/.com.apple.mobile_container_manager.metadata.plist" 2>/dev/null | grep -q FileProvider.LocalStorage && cp .maestro/ticket.pdf "$g/File Provider Storage/"
done
mkdir -p .maestro/out && cd .maestro/out
maestro test ../pro-paywall.yaml
