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
NSColor(srgbRed: 0.066, green: 0.30, blue: 0.91, alpha: 1).setFill()
NSBezierPath(roundedRect: tile, xRadius: 190, yRadius: 190).fill()
let style = NSImage.SymbolConfiguration(pointSize: 426, weight: .regular)
    .applying(NSImage.SymbolConfiguration(paletteColors: [.white]))
let pages = NSImage(systemSymbolName: "doc.on.doc", accessibilityDescription: nil)!
    .withSymbolConfiguration(style)!
let glyph = NSRect(
    x: (CGFloat(size) - pages.size.width) / 2,
    y: (CGFloat(size) - pages.size.height) / 2,
    width: pages.size.width,
    height: pages.size.height
)
pages.draw(in: glyph)
NSGraphicsContext.restoreGraphicsState()
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
