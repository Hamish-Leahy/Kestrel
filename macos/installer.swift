import AppKit

// Render native type over the vector landscape at both Finder display scales.
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
let landscape = NSImage(contentsOfFile: "macos/installer.svg")!
let size = landscape.size

func centered(_ text: String, top: CGFloat, font: NSFont, color: NSColor, tracking: CGFloat) {
    let label = NSAttributedString(string: text, attributes: [
        .font: font, .foregroundColor: color, .kern: tracking,
    ])
    label.draw(at: NSPoint(x: (size.width - label.size().width) / 2,
                           y: size.height - top - label.size().height))
}

for scale in [1, 2] {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil,
        pixelsWide: Int(size.width) * scale, pixelsHigh: Int(size.height) * scale,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSGraphicsContext.current!.cgContext.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
    landscape.draw(in: NSRect(origin: .zero, size: size))
    centered("Install Kestrel", top: 52, font: .systemFont(ofSize: 42, weight: .bold),
             color: NSColor(srgbRed: 0.20, green: 0.13, blue: 0.13, alpha: 1), tracking: -0.8)
    centered("Drag Kestrel into the Applications folder.", top: 113,
             font: .systemFont(ofSize: 18, weight: .medium),
             color: NSColor(srgbRed: 0.42, green: 0.31, blue: 0.26, alpha: 1), tracking: -0.1)
    NSGraphicsContext.restoreGraphicsState()
    let name = scale == 1 ? "installer.png" : "installer@2x.png"
    try bitmap.representation(using: .png, properties: [:])!.write(to: folder.appendingPathComponent(name))
}
