use svg2pdf::{usvg, ConversionOptions, PageOptions};
use lopdf::{Document, Object, ObjectId};
use tauri::Manager;
mod autosave;
mod midi_input;

/// Build usvg options with system fonts + bundled Bravura.otf embedded.
fn build_usvg_options(app_handle: &tauri::AppHandle) -> usvg::Options<'static> {
    let mut options = usvg::Options::default();
    options.fontdb_mut().load_system_fonts();
    // Load bundled Bravura.otf from Tauri resources
    if let Ok(res_dir) = app_handle.path().resource_dir() {
        let bravura = res_dir.join("Bravura.otf");
        if bravura.exists() {
            options.fontdb_mut().load_font_file(&bravura).ok();
        }
    }
    options
}

/// Convert a single SVG string to a single-page PDF (bytes).
fn svg_to_pdf_bytes(svg_str: &str, options: &usvg::Options) -> Result<Vec<u8>, String> {
    let tree = usvg::Tree::from_str(svg_str, options)
        .map_err(|e| format!("usvg: {e}"))?;
    svg2pdf::to_pdf(&tree, ConversionOptions::default(), PageOptions::default())
        .map_err(|e| format!("svg2pdf: {e}"))
}

/// Merge single-page PDFs into a multi-page PDF using lopdf.
fn merge_pdf_pages(pdfs: Vec<Vec<u8>>) -> Result<Vec<u8>, String> {
    if pdfs.is_empty() {
        return Err("no pages".into());
    }
    if pdfs.len() == 1 {
        return Ok(pdfs.into_iter().next().unwrap());
    }

    let mut merged = Document::with_version("1.5");
    let pages_id: ObjectId = merged.new_object_id();
    let catalog_id = merged.new_object_id();
    let mut kids = Vec::with_capacity(pdfs.len());
    for bytes in pdfs {
        let mut doc = Document::load_mem(&bytes).map_err(|e| e.to_string())?;
        if doc.get_pages().len() != 1 { return Err("expected a single-page PDF".into()); }
        let first_id = merged.max_id.checked_add(1).ok_or("too many PDF objects")?;
        let count = u32::try_from(doc.objects.len()).map_err(|_| "too many PDF objects")?;
        // lopdf also needs a free object number after the last one for the xref stream.
        first_id.checked_add(count).ok_or("too many PDF objects")?;
        doc.renumber_objects_with(first_id);
        let source_tree = doc.catalog().and_then(|d| d.get(b"Pages")).and_then(Object::as_reference)
            .map_err(|e| e.to_string())?;
        // A page may inherit Resources, MediaBox, CropBox and Rotate from its Pages ancestors.
        // Attach the source tree intact so its actual drawing environment survives the merge.
        doc.get_object_mut(source_tree).and_then(Object::as_dict_mut)
            .map_err(|e| e.to_string())?.set("Parent", pages_id);
        kids.push(Object::Reference(source_tree));
        merged.max_id = doc.max_id;
        if doc.version > merged.version { merged.version = doc.version; }
        merged.objects.extend(doc.objects);
    }

    let mut pages_dict = lopdf::Dictionary::new();
    pages_dict.set("Type", Object::Name(b"Pages".to_vec()));
    pages_dict.set("Count", Object::Integer(kids.len() as i64));
    pages_dict.set("Kids", Object::Array(kids));
    merged.objects.insert(pages_id, Object::Dictionary(pages_dict));

    // Build /Catalog
    let mut cat_dict = lopdf::Dictionary::new();
    cat_dict.set("Type", Object::Name(b"Catalog".to_vec()));
    cat_dict.set("Pages", Object::Reference(pages_id));
    merged.objects.insert(catalog_id, Object::Dictionary(cat_dict));

    merged.trailer.set("Root", Object::Reference(catalog_id));
    merged.prune_objects();

    let mut buf: Vec<u8> = Vec::new();
    merged.save_to(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

#[cfg(test)]
mod pdf_merge_tests {
    use super::*;
    use lopdf::{dictionary, xref::XrefType, Stream};
    use std::collections::HashSet;

    fn single_page(number: i64) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
        let root = doc.new_object_id();
        let pages = doc.new_object_id();
        let contents = doc.add_object(Stream::new(dictionary! {}, format!("% page {number}\n").into_bytes()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages, "Contents" => contents,
            "MediaBox" => vec![0.into(), 0.into(), (590 + number).into(), (840 + number).into()],
        });
        doc.objects.insert(pages, dictionary! {
            "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1,
        }.into());
        doc.objects.insert(root, dictionary! { "Type" => "Catalog", "Pages" => pages }.into());
        doc.trailer.set("Root", root);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        bytes
    }

    #[test]
    fn empty_and_single_page_exports() {
        assert!(merge_pdf_pages(vec![]).is_err());
        let page = single_page(1);
        assert_eq!(merge_pdf_pages(vec![page.clone()]).unwrap(), page);
    }

    fn inherited_page(number: i64) -> Vec<u8> {
        let mut doc = Document::with_version("1.7");
        let root = doc.new_object_id();
        let pages = doc.new_object_id();
        let mark = doc.add_object(Stream::new(dictionary! {
            "Type" => "XObject", "Subtype" => "Form",
            "BBox" => vec![0.into(), 0.into(), 100.into(), 80.into()],
        }, format!("0 g 10 15 {} 20 re f\n", 10 * number).into_bytes()));
        let content = doc.add_object(Stream::new(dictionary! {}, b"q /Mark Do Q\n".to_vec()));
        let page = doc.add_object(dictionary! {"Type" => "Page", "Parent" => pages, "Contents" => content});
        doc.objects.insert(pages, dictionary! {
            "Type" => "Pages", "Count" => 1, "Kids" => vec![page.into()],
            "MediaBox" => vec![0.into(), 0.into(), 100.into(), 80.into()],
            "CropBox" => vec![5.into(), 5.into(), 95.into(), 75.into()],
            "Rotate" => number * 90, "Resources" => dictionary! {"XObject" => dictionary! {"Mark" => mark}},
        }.into());
        doc.objects.insert(root, dictionary! {"Type" => "Catalog", "Pages" => pages}.into());
        doc.trailer.set("Root", root);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        bytes
    }

    #[test]
    fn inherited_page_geometry_and_drawing_resources_survive() {
        fn inherited<'a>(doc: &'a Document, mut id: ObjectId, key: &[u8]) -> &'a Object {
            loop {
                let dict = doc.get_dictionary(id).unwrap();
                if let Ok(value) = dict.get(key) { return value; }
                id = dict.get(b"Parent").unwrap().as_reference().unwrap();
            }
        }
        let merged = Document::load_mem(&merge_pdf_pages(vec![inherited_page(1), inherited_page(2)]).unwrap()).unwrap();
        assert_eq!(merged.version, "1.7");
        for (number, page_id) in merged.get_pages() {
            assert_eq!(inherited(&merged, page_id, b"MediaBox").as_array().unwrap()[2].as_i64().unwrap(), 100);
            assert_eq!(inherited(&merged, page_id, b"CropBox").as_array().unwrap()[2].as_i64().unwrap(), 95);
            assert_eq!(inherited(&merged, page_id, b"Rotate").as_i64().unwrap(), i64::from(number) * 90);
            assert_eq!(merged.get_page_content(page_id).unwrap(), b"q /Mark Do Q\n");
            let resources = inherited(&merged, page_id, b"Resources").as_dict().unwrap();
            let marks = resources.get(b"XObject").unwrap().as_dict().unwrap();
            let mark = marks.get(b"Mark").unwrap().as_reference().unwrap();
            let stream = merged.get_object(mark).unwrap().as_stream().unwrap();
            assert_eq!(stream.content, format!("0 g 10 15 {} 20 re f\n", number * 10).as_bytes());
        }
    }

    #[test]
    fn forty_pages_keep_order_size_content_and_dense_ids() {
        let count = 40;
        let pages = (1..=count).map(single_page).collect();
        let merged = Document::load_mem(&merge_pdf_pages(pages).unwrap()).unwrap();
        let index = merged.get_pages();
        assert_eq!(index.len(), count as usize);
        assert!(merged.max_id <= count as u32 * 4 + 4);
        let mut page_ids = HashSet::new();
        let mut content_ids = HashSet::new();
        for (number, id) in index {
            let page = merged.get_object(id).unwrap().as_dict().unwrap();
            assert!(page_ids.insert(id));
            assert!(content_ids.insert(page.get(b"Contents").unwrap().as_reference().unwrap()));
            let bounds = page.get(b"MediaBox").unwrap().as_array().unwrap();
            assert_eq!(bounds[2].as_i64().unwrap(), 590 + i64::from(number));
            assert_eq!(bounds[3].as_i64().unwrap(), 840 + i64::from(number));
            assert_eq!(merged.get_page_content(id).unwrap(), format!("% page {number}\n").as_bytes());
        }
    }
}

#[tauri::command]
fn export_pdf_cmd(
    pages_svg: Vec<String>,
    width_pt: f32,
    height_pt: f32,
    out_path: String,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    let _ = (width_pt, height_pt); // embedded in SVG viewBox
    let options = build_usvg_options(&app_handle);

    let page_pdfs: Result<Vec<Vec<u8>>, String> = pages_svg
        .iter()
        .map(|svg| svg_to_pdf_bytes(svg, &options))
        .collect();
    let page_pdfs = page_pdfs?;

    let merged = merge_pdf_pages(page_pdfs)?;
    std::fs::write(&out_path, &merged).map_err(|e| e.to_string())
}

// ---------------- OMR：经 Antigravity CLI (`agy`) 驱动 Gemini ----------------

/// 运行 agy print 模式，返回 stdout。print 模式必须关闭 stdin，否则会一直等待输入而挂起。
fn run_agy(args: &[&str]) -> Result<String, String> {
    use std::process::{Command, Stdio};
    let output = Command::new("agy")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("启动 agy 失败：{e}（请确认已安装 Antigravity CLI / agy 在 PATH 中）"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let details = if stderr.trim().is_empty() { String::from_utf8_lossy(&output.stdout) } else { stderr };
        return Err(format!(
            "agy 退出码 {:?}\n{}",
            output.status.code(),
            details
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// 从 agy 输出里抽取 MusicXML 文档（去 markdown 围栏，截取 <score-partwise>..</score-partwise>）。
fn extract_musicxml(stdout: &str) -> Option<String> {
    use quick_xml::{events::Event, Reader};
    const ROOT: &str = "<score-partwise";
    for (start, _) in stdout.match_indices(ROOT) {
        let candidate = &stdout[start..];
        if !candidate.as_bytes().get(ROOT.len()).is_some_and(|b| b.is_ascii_whitespace() || matches!(b, b'/' | b'>')) {
            continue;
        }
        let mut reader = Reader::from_str(candidate);
        match reader.read_event() {
            Ok(Event::Start(tag)) if tag.name().as_ref() == b"score-partwise" => {
                if reader.read_to_end(tag.name()).is_err() { continue; }
            }
            Ok(Event::Empty(tag)) if tag.name().as_ref() == b"score-partwise" => {}
            _ => continue,
        }
        let end = usize::try_from(reader.buffer_position()).ok()?;
        return Some(format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{}", &candidate[..end]));
    }
    None
}

#[cfg(test)]
mod agy_output_tests {
    use super::extract_musicxml;

    #[test]
    fn only_a_complete_document_after_an_opening_tag_is_returned() {
        assert!(extract_musicxml("</score-partwise>\n<score-partwise>").is_none());
        assert!(extract_musicxml("no document").is_none());
        let doc = "<score-partwise version=\"4.0\"><part/></score-partwise>";
        let result = extract_musicxml(&format!("log\n```xml\n{doc}\n```\n{doc}")).unwrap();
        assert_eq!(result, format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{doc}"));
    }

    #[test]
    fn comments_cdata_and_literal_lyrics_are_preserved() {
        let doc = "<score-partwise><!-- </score-partwise> --><part><text><![CDATA[```xml </score-partwise>]]></text></part></score-partwise>";
        let result = extract_musicxml(&format!("<score-partwise-example>\n```xml\n{doc}\n```\n{doc}")).unwrap();
        assert_eq!(result, format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{doc}"));
        assert!(extract_musicxml("<score-partwise-typo></score-partwise>").is_none());
        assert!(extract_musicxml("<score-partwise><part></score-partwise>").is_none());
    }
}

/// 整页简谱图 → MusicXML（Gemini 方案）。
#[tauri::command]
fn omr_gemini_cmd(image_path: String, model: Option<String>) -> Result<String, String> {
    let model = model.unwrap_or_else(|| "Gemini 3.1 Pro (High)".into());
    let dir = std::path::Path::new(&image_path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let prompt = format!(
        "你是简谱(jianpu / numbered musical notation) OCR 引擎。请查看图片文件：{image_path}\n\
         这是一页简谱(数字 1-7 表示音级，可能有八度点、下划线、增时线、附点、小节线、歌词)。\n\
         把其中的乐谱转写成 MusicXML 3.0 partwise(score-partwise)，规则：\n\
         - 数字 1-7 = 调内音级(可动 do)，按标题里的调号(如 1=C)映射成 <pitch>；\n\
         - 数字上/下的点 = 高/低八度；下划线每条使时值减半(无线=四分,一条=八分,两条=十六分)；\n\
         - 增时线 - 表示延长一拍；附点 . 表示附点；小节线 | 分小节；休止符 0；\n\
         - 只做主旋律单声部即可。\n\
         只输出 MusicXML 文档本身(以 <?xml 开头到 </score-partwise> 结束)，不要任何解释、不要代码围栏。"
    );
    let out = run_agy(&[
        "-p", &prompt, "--add-dir", &dir, "--new-project",
        "--dangerously-skip-permissions", "--model", &model, "--print-timeout", "8m",
    ])?;
    extract_musicxml(&out).ok_or_else(|| format!("未能从 agy 输出解析出 MusicXML：\n{}", out.chars().take(500).collect::<String>()))
}

// ── 简谱 OMR 原生 OCR 推理（onnxruntime via ort）─────────────────────────────
// 前端 paddleocr.ts 在 Tauri 下把预处理好的输入张量经二进制 IPC 交来，这里用原生 onnxruntime
// 跑 session.run 再把 logits 传回（CTC 解码/几何仍在前端）。比浏览器 wasm 多线程快 ~3×。
//
// 二进制协议（避开 JSON 序列化大数组的开销）——
//   请求体: [model u8(0=rec,1=det)][ndims u8][dims i32×ndims (LE)][f32 data (LE)]
//   响应体: [ndims u8][dims i32×ndims (LE)][f32 data (LE)]
use std::sync::Mutex;

static REC_SESS: Mutex<Option<ort::session::Session>> = Mutex::new(None);
static DET_SESS: Mutex<Option<ort::session::Session>> = Mutex::new(None);

fn ocr_model_path(app: &tauri::AppHandle, file: &str) -> Result<std::path::PathBuf, String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("ocr").join(file))
}

fn ensure_ocr_session(
    slot: &mut Option<ort::session::Session>,
    app: &tauri::AppHandle,
    file: &str,
) -> Result<(), String> {
    if slot.is_none() {
        let path = ocr_model_path(app, file)?;
        let sess = ort::session::Session::builder()
            .map_err(|e| e.to_string())?
            .with_intra_threads(4)
            .map_err(|e| e.to_string())?
            .commit_from_file(&path)
            .map_err(|e| format!("加载模型 {} 失败: {}", path.display(), e))?;
        *slot = Some(sess);
    }
    Ok(())
}

#[inline]
fn ri32(b: &[u8], o: usize) -> i32 {
    i32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

/// 跑一次推理。model 0=rec,1=det；mode 0=完整 f32 输出，1=每时间步 argmax 索引 [N,T]（仅 rec，
/// 把 [N,T,18710] logits 的 ~18710× 传输量砍成索引）。返回 (输出维度, 输出数据字节：mode1=int32 索引，mode0=f32)。
fn infer_one(
    app: &tauri::AppHandle,
    model: i32,
    mode: i32,
    dims: Vec<i64>,
    data: Vec<f32>,
) -> Result<(Vec<i32>, Vec<u8>), String> {
    let (slot_mutex, file) = if model == 0 {
        (&REC_SESS, "rec.onnx")
    } else {
        (&DET_SESS, "det.onnx")
    };
    let mut guard = slot_mutex.lock().map_err(|e| e.to_string())?;
    ensure_ocr_session(&mut guard, app, file)?;
    let sess = guard.as_mut().unwrap();
    let iname = sess.inputs()[0].name().to_string();
    let oname = sess.outputs()[0].name().to_string();
    let tensor = ort::value::Tensor::from_array((dims, data)).map_err(|e| e.to_string())?;
    let outputs = sess
        .run(ort::inputs![iname.as_str() => tensor])
        .map_err(|e| e.to_string())?;
    let (shape, out) = outputs[oname.as_str()]
        .try_extract_tensor::<f32>()
        .map_err(|e| e.to_string())?;

    if mode == 1 {
        let (bn, t, c) = (shape[0] as usize, shape[1] as usize, shape[2] as usize);
        let mut idx: Vec<i32> = Vec::with_capacity(bn * t);
        for i in 0..bn * t {
            let base = i * c;
            let mut best = 0usize;
            let mut bv = f32::NEG_INFINITY;
            for k in 0..c {
                let v = out[base + k];
                if v > bv {
                    bv = v;
                    best = k;
                }
            }
            idx.push(best as i32);
        }
        Ok((vec![bn as i32, t as i32], bytemuck::cast_slice(&idx).to_vec()))
    } else {
        let out_dims: Vec<i32> = shape.iter().map(|&d| d as i32).collect();
        Ok((out_dims, bytemuck::cast_slice(out).to_vec()))
    }
}

/// 从字节流按偏移解析一个子请求 int32[model,mode,ndims,dims...] + f32[data]，返回解析结果与推进后的偏移。
fn parse_req(body: &[u8], mut off: usize) -> Result<(i32, i32, Vec<i64>, Vec<f32>, usize), String> {
    if body.len() < off + 12 {
        return Err("omr_onnx 子请求头越界".into());
    }
    let model = ri32(body, off);
    let mode = ri32(body, off + 4);
    let ndims = ri32(body, off + 8) as usize;
    off += 12;
    if body.len() < off + ndims * 4 {
        return Err("omr_onnx 维度越界".into());
    }
    let mut dims: Vec<i64> = Vec::with_capacity(ndims);
    for i in 0..ndims {
        dims.push(ri32(body, off + i * 4) as i64);
    }
    off += ndims * 4;
    let n: usize = dims.iter().map(|&d| d as usize).product();
    if body.len() < off + n * 4 {
        return Err("omr_onnx 数据越界".into());
    }
    let mut data: Vec<f32> = vec![0.0; n];
    for (i, v) in data.iter_mut().enumerate() {
        let b = off + i * 4;
        *v = f32::from_le_bytes([body[b], body[b + 1], body[b + 2], body[b + 3]]);
    }
    off += n * 4;
    Ok((model, mode, dims, data, off))
}

fn write_result(resp: &mut Vec<u8>, out_dims: &[i32], out_bytes: &[u8]) {
    resp.extend_from_slice(&(out_dims.len() as i32).to_le_bytes());
    for &d in out_dims {
        resp.extend_from_slice(&d.to_le_bytes());
    }
    resp.extend_from_slice(out_bytes);
}

/// 单张量推理。请求 int32[model,mode,ndims,dims...]+f32[data]；响应 int32[ndims,dims...]+data。
#[tauri::command]
fn omr_onnx(
    app: tauri::AppHandle,
    request: tauri::ipc::Request,
) -> Result<tauri::ipc::Response, String> {
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(v) => v.as_slice(),
        _ => return Err("omr_onnx 需要原始字节请求体".into()),
    };
    let (model, mode, dims, data, _) = parse_req(body, 0)?;
    let (out_dims, out_bytes) = infer_one(&app, model, mode, dims, data)?;
    let mut resp: Vec<u8> = Vec::with_capacity((1 + out_dims.len()) * 4 + out_bytes.len());
    write_result(&mut resp, &out_dims, &out_bytes);
    Ok(tauri::ipc::Response::new(resp))
}

/// 多张量批量推理（一次 IPC 携带 N 个子请求，内部逐个 session.run）——把 Tauri 每次 ~数 ms 的往返开销
/// 从 N 次压到 1 次，同时保持逐个推理的算力最优。请求 int32[count] + count×子请求；
/// 响应 int32[count] + count×(int32[ndims,dims...]+data)。
#[tauri::command]
fn omr_onnx_batch(
    app: tauri::AppHandle,
    request: tauri::ipc::Request,
) -> Result<tauri::ipc::Response, String> {
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(v) => v.as_slice(),
        _ => return Err("omr_onnx_batch 需要原始字节请求体".into()),
    };
    if body.len() < 4 {
        return Err("omr_onnx_batch 请求体过短".into());
    }
    let count = ri32(body, 0) as usize;
    let mut off = 4usize;
    let mut resp: Vec<u8> = Vec::new();
    resp.extend_from_slice(&(count as i32).to_le_bytes());
    for _ in 0..count {
        let (model, mode, dims, data, next) = parse_req(body, off)?;
        off = next;
        let (out_dims, out_bytes) = infer_one(&app, model, mode, dims, data)?;
        write_result(&mut resp, &out_dims, &out_bytes);
    }
    Ok(tauri::ipc::Response::new(resp))
}

// ---------------- MIDI playback (macOS AVMIDIPlayer) ----------------
// Plays a Standard MIDI File (bytes) through AVFoundation's built-in DLS GM sound
// bank — much fuller timbre than a bare Web Audio oscillator. The player must be
// kept alive (held in managed state) or it stops the moment it is dropped.

#[cfg(target_os = "macos")]
struct MidiPlayer(objc2::rc::Retained<objc2_avf_audio::AVMIDIPlayer>);
// AVFoundation objects are safe to drive across threads; Retained<_> is marked
// !Send only out of caution. We only ever create/stop from Tauri command threads.
#[cfg(target_os = "macos")]
unsafe impl Send for MidiPlayer {}
#[cfg(target_os = "macos")]
unsafe impl Sync for MidiPlayer {}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MidiState(std::sync::Mutex<Option<MidiPlayer>>);

#[cfg(target_os = "macos")]
#[tauri::command]
fn midi_play_cmd(
    bytes: Vec<u8>,
    start_seconds: f64,
    state: tauri::State<MidiState>,
) -> Result<(), String> {
    use objc2::AnyThread;
    use objc2_avf_audio::AVMIDIPlayer;
    use objc2_foundation::NSData;

    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(prev) = guard.take() {
        unsafe { prev.0.stop() };
    }
    let data = NSData::with_bytes(&bytes);
    let player = unsafe {
        AVMIDIPlayer::initWithData_soundBankURL_error(AVMIDIPlayer::alloc(), &data, None)
    }
    .map_err(|e| format!("AVMIDIPlayer init: {e:?}"))?;
    unsafe {
        player.prepareToPlay();
        if start_seconds > 0.0 {
            player.setCurrentPosition(start_seconds); // seek to the selected note
        }
        player.play(std::ptr::null_mut());
    }
    *guard = Some(MidiPlayer(player));
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn midi_stop_cmd(state: tauri::State<MidiState>) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(prev) = guard.take() {
        unsafe { prev.0.stop() };
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn midi_play_cmd(_bytes: Vec<u8>, _start_seconds: f64) -> Result<(), String> {
    Err("native MIDI playback is only available on macOS".into())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn midi_stop_cmd() -> Result<(), String> {
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(midi_input::MidiInputState::default());
    #[cfg(target_os = "macos")]
    let builder = builder.manage(MidiState::default());
    builder
        .invoke_handler(tauri::generate_handler![
            autosave::autosave_write,
            autosave::autosave_list,
            autosave::autosave_read,
            export_pdf_cmd,
            omr_gemini_cmd,
            omr_onnx,
            omr_onnx_batch,
            midi_play_cmd,
            midi_stop_cmd,
            midi_input::midi_input_available,
            midi_input::midi_input_list,
            midi_input::midi_input_connect,
            midi_input::midi_input_disconnect
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
