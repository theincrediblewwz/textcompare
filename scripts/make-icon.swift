import AppKit

let size = 1024
let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)

let tile = NSRect(x: 92, y: 92, width: 840, height: 840)
NSGraphicsContext.saveGraphicsState()
let shadow = NSShadow()
shadow.shadowColor = NSColor.black.withAlphaComponent(0.2)
shadow.shadowBlurRadius = 21
shadow.shadowOffset = NSSize(width: 0, height: -10)
shadow.set()
NSColor(srgbRed: 0.98, green: 0.985, blue: 1, alpha: 1).setFill()
NSBezierPath(roundedRect: tile, xRadius: 190, yRadius: 190).fill()
NSGraphicsContext.restoreGraphicsState()
let mark = NSImage(contentsOfFile: CommandLine.arguments[2])!
NSGraphicsContext.current?.imageInterpolation = .high
mark.draw(in: tile.insetBy(dx: 22, dy: 22))
NSGraphicsContext.restoreGraphicsState()
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
