//! 给要操作的那个窗口和它弹出来的小窗口画一张图。叫窗口自己画，不截屏幕：旁边的、盖在上面的别的窗口拍不进来。
//! 图只在内存里，画完就给出去，不写文件。

use windows::Win32::Foundation::{HGLOBAL, HWND};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY, SelectObject,
    SetBrushOrgEx, SetStretchBltMode, StretchBlt,
};
use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_ContainerFormatPng, GUID_WICPixelFormat24bppBGR, IWICImagingFactory, WICBitmapEncoderNoCache};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, STREAM_SEEK_SET};
use windows::core::GUID;
use xm_cu_agent::desktop::Picture;
use xm_cu_agent::geometry::{drop_fourth_byte, fit, is_blank, to_drawn};
use xm_cu_agent::protocol::{IMAGE_BASE64, Rect};

use super::windows_list::{bounds, dpi_of, is_stuck, outer_bounds};

/// 连显卡画的内容一起要。
const RENDER_FULL_CONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
/// 再大就不画了：几个 4K 屏拼在一起也用不到。
const MAX_PIXELS: i64 = 64 * 1024 * 1024;

/// 内存里的一张画布，一个点四个字节，从上往下。
struct Canvas {
    context: HDC,
    bitmap: HBITMAP,
    before: HGDIOBJ,
    pixels: *mut u8,
    width: i32,
    height: i32,
}

impl Canvas {
    fn new(width: i32, height: i32) -> Option<Canvas> {
        if width <= 0 || height <= 0 || i64::from(width) * i64::from(height) > MAX_PIXELS {
            return None;
        }
        let header = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // 负的是从上往下。
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };
        let info = BITMAPINFO { bmiHeader: header, ..Default::default() };
        let mut pixels = std::ptr::null_mut();
        // SAFETY: 只建内存里的东西，跟屏幕没有关系；有一样没建成就把前面的收掉。
        unsafe {
            let context = CreateCompatibleDC(None);
            if context.is_invalid() {
                return None;
            }
            let Ok(bitmap) = CreateDIBSection(Some(context), &info, DIB_RGB_COLORS, &mut pixels, None, 0) else {
                let _ = DeleteDC(context);
                return None;
            };
            let before = SelectObject(context, bitmap.into());
            Some(Canvas { context, bitmap, before, pixels: pixels.cast(), width, height })
        }
    }

    fn pixels(&self) -> &[u8] {
        // SAFETY: 先等画完。系统给的这一块正好是宽乘高乘四，跟 `self` 一起活着，这时没有别人在写。
        unsafe {
            let _ = GdiFlush();
            std::slice::from_raw_parts(self.pixels, self.width as usize * self.height as usize * 4)
        }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        // SAFETY: 都是自己建的，先把原来的放回去再删，各删一次。
        unsafe {
            SelectObject(self.context, self.before);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.context);
        }
    }
}

/// `windows` 是主窗口在前、小窗口在后，后面的画在上面。
pub fn capture(windows: &[HWND], maximum_edge: u32) -> Option<Picture> {
    let areas: Vec<(HWND, Rect, Rect)> = windows.iter().map(|window| Some((*window, bounds(*window)?, outer_bounds(*window)?))).collect::<Option<_>>()?;
    let area = areas.iter().map(|(_, shown, _)| *shown).reduce(|left, right| left.union(&right))?;
    let whole = Canvas::new(area.width, area.height)?;
    for (window, shown, outer) in &areas {
        if is_stuck(*window) {
            return None;
        }
        let (own_dpi, screen_dpi) = dpi_of(*window);
        let drawn = |length| to_drawn(length, own_dpi, screen_dpi);
        let own = Canvas::new(drawn(outer.width), drawn(outer.height))?;
        // SAFETY: 叫窗口画到我们自己的画布上；再把看得见的那一块拼过去，超出的系统自己会裁掉。
        unsafe {
            if !PrintWindow(*window, own.context, RENDER_FULL_CONTENT).as_bool() {
                return None;
            }
            let (left, top, width, height) = (drawn(shown.x - outer.x), drawn(shown.y - outer.y), drawn(shown.width), drawn(shown.height));
            if !StretchBlt(whole.context, shown.x - area.x, shown.y - area.y, shown.width, shown.height, Some(own.context), left, top, width, height, SRCCOPY).as_bool() {
                return None;
            }
        }
        if is_blank(own.pixels(), 4) {
            return None;
        }
    }
    let (width, height) = fit(area.width, area.height, maximum_edge);
    let small = Canvas::new(width, height)?;
    // SAFETY: 两张都是自己的画布，大小照实给。
    let drawn = unsafe {
        SetStretchBltMode(small.context, HALFTONE);
        let _ = SetBrushOrgEx(small.context, 0, 0, None);
        StretchBlt(small.context, 0, 0, width, height, Some(whole.context), 0, 0, area.width, area.height, SRCCOPY).as_bool()
    };
    if !drawn {
        return None;
    }
    let pixels = drop_fourth_byte(small.pixels());
    let (width, height) = (width as u32, height as u32);
    // 先要不走样的那种，太大了再换。
    let small_enough = |bytes: &Vec<u8>| bytes.len().div_ceil(3) * 4 <= IMAGE_BASE64;
    let (mime_type, bytes) = match encode(&pixels, width, height, &GUID_ContainerFormatPng).filter(small_enough) {
        Some(bytes) => ("image/png", bytes),
        None => ("image/jpeg", encode(&pixels, width, height, &GUID_ContainerFormatJpeg).filter(small_enough)?),
    };
    Some(Picture { area, width, height, mime_type, bytes })
}

fn encode(pixels: &[u8], width: u32, height: u32, format: &GUID) -> Option<Vec<u8>> {
    // SAFETY: 系统自带的编码器，写进内存里的一条流；`pixels` 是宽乘高乘三，一行多长照实给。
    unsafe {
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true).ok()?;
        let encoder = factory.CreateEncoder(format, std::ptr::null()).ok()?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache).ok()?;
        let mut frame = None;
        encoder.CreateNewFrame(&mut frame, std::ptr::null_mut()).ok()?;
        let frame = frame?;
        frame.Initialize(None).ok()?;
        frame.SetSize(width, height).ok()?;
        let mut kind = GUID_WICPixelFormat24bppBGR;
        frame.SetPixelFormat(&mut kind).ok()?;
        // 它要换一种排法的话，照原来的写进去颜色就全乱了。
        if kind != GUID_WICPixelFormat24bppBGR {
            return None;
        }
        frame.WritePixels(height, width * 3, pixels).ok()?;
        frame.Commit().ok()?;
        encoder.Commit().ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut bytes = Vec::new();
        let mut buffer = vec![0_u8; 64 * 1024];
        loop {
            let mut length = 0;
            stream.Read(buffer.as_mut_ptr().cast(), buffer.len() as u32, Some(&mut length)).ok().ok()?;
            if length == 0 {
                return Some(bytes);
            }
            bytes.extend_from_slice(&buffer[..length as usize]);
        }
    }
}
