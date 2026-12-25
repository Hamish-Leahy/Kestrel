import AppKit

let folder = URL(fileURLWithPath: CommandLine.arguments[1])
let logo = NSImage(contentsOfFile: "public/kestrel.svg")!
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let n = size * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: n, pixelsHigh: n,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        let u = CGFloat(n) / 100
        let tile = NSBezierPath(roundedRect: NSRect(x: 8*u, y: 8*u, width: 84*u, height: 84*u),
                                xRadius: 19*u, yRadius: 19*u)
        NSColor(white: 0.98, alpha: 1).setFill()
        tile.fill()
        NSColor(white: 0.9, alpha: 1).setStroke()
        tile.lineWidth = 0.4*u
        tile.stroke()
        logo.draw(in: NSRect(x: 17*u, y: 16*u, width: 68*u, height: 68*u))
        NSGraphicsContext.restoreGraphicsState()
        let suffix = scale == 2 ? "@2x" : ""
        let filename = "icon_\(size)x\(size)\(suffix).png"
        try bitmap.representation(using: .png, properties: [:])!.write(to: folder.appendingPathComponent(filename))
    }
}
