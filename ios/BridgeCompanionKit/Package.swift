// swift-tools-version: 6.0
// What the iPhone app and its Live Activity share. Only the ActivityKit
// conformance is iOS-only, so it builds and tests on a Mac with `swift test`.
import PackageDescription

let package = Package(
    name: "BridgeCompanionKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "BridgeCompanionKit", targets: ["BridgeCompanionKit"]),
    ],
    targets: [
        .target(name: "BridgeCompanionKit"),
        .testTarget(name: "BridgeCompanionKitTests", dependencies: ["BridgeCompanionKit"]),
    ]
)
