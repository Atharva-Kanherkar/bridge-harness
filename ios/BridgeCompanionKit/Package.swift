// swift-tools-version: 6.0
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
