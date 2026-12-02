"""Exercise the product's Rust PDF, recovery and CLI implementations without starting Tauri.

Arguments: source tree, tree containing the regression tests, output directory, log file.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def between(text, start, end):
    first = text.index(start)
    return text[first:text.index(end, first + len(start))]


def read_source(root, name):
    return (root / "src-tauri/src" / name).read_text(encoding="utf-8")


source, reference, output_dir, log_file = (Path(arg).resolve() for arg in sys.argv[1:])
output_dir.mkdir(parents=True, exist_ok=True)
log_file.parent.mkdir(parents=True, exist_ok=True)
harness = Path(__file__).resolve().parent / "native-harness"
lib = read_source(source, "lib.rs")
reference_lib = read_source(reference, "lib.rs")
pdf = between(lib, "/// Merge single-page PDFs", "\n#[")
pdf_tests = between(reference_lib, "#[cfg(test)]\nmod pdf_merge_tests", "#[tauri::command]")
samples = """
    #[test]
    fn sample_page_ids_and_write_raster_comparison() {
        for count in [2, 8, 12, 16] {
            let inputs = (1..=count).map(single_page).collect();
            let merged = Document::load_mem(&merge_pdf_pages(inputs).unwrap()).unwrap();
            println!("PDF pages={count} maximum_object_id={}", merged.max_id);
        }
        let directory = std::path::PathBuf::from(std::env::var_os("YUANQIN_AUDIT_PDF_DIR").unwrap());
        let sources = vec![inherited_page(1), inherited_page(2)];
        for (index, bytes) in sources.iter().enumerate() {
            std::fs::write(directory.join(format!("source-{}.pdf", index + 1)), bytes).unwrap();
        }
        std::fs::write(directory.join("merged.pdf"), merge_pdf_pages(sources).unwrap()).unwrap();
    }
"""
pdf_tests = pdf_tests.rstrip()[:-1] + samples + "}\n"
backup_marker = "#[cfg(test)]\nmod tests"
backup = read_source(source, "autosave.rs").partition(backup_marker)[0].replace("#[tauri::command]\n", "")
backup += backup_marker + read_source(reference, "autosave.rs").split(backup_marker, 1)[1]
agy_marker = "/// 整页简谱图 → MusicXML"
agy = between(lib, "/// 运行 agy print 模式", agy_marker).partition("#[cfg(test)]")[0]
agy += between(reference_lib, "#[cfg(test)]\nmod agy_output_tests", agy_marker)
agy += """
#[test]
fn successful_cli_still_yields_xml() {
    let xml = run_agy(&["complete"]).unwrap();
    assert!(extract_musicxml(&xml).unwrap().contains("<part/>"));
}
#[test]
fn failed_cli_with_stdout_preserves_failure_and_diagnostics() {
    let message = run_agy(&["incomplete"]).unwrap_err();
    assert!(message.contains("7") && message.contains("Recognition incomplete"));
    let message = run_agy(&["stdout-only"]).unwrap_err();
    assert!(message.contains("8") && message.contains("Diagnostic on stdout"));
}
"""
dummy_cli = """
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("stdout-only") => { println!("Diagnostic on stdout"); std::process::exit(8); }
        Some("incomplete") => {
            println!("<score-partwise><part/></score-partwise>");
            eprintln!("Recognition incomplete"); std::process::exit(7);
        }
        Some("complete") => println!("<score-partwise><part/></score-partwise>"),
        _ => std::process::exit(9),
    }
}
"""


def compare_rasters(folder, log):
    renderer = shutil.which("pdftoppm")
    if not renderer:
        print("No local pdftoppm. Pixel comparison skipped.", file=log)
        return
    for prefix in ("merged", "source-1", "source-2"):
        subprocess.run([renderer, "-r", "96", "-cropbox", str(folder / f"{prefix}.pdf"), str(folder / prefix)],
                       check=True, stdout=log, stderr=log)
    for page in (1, 2):
        original = (folder / f"source-{page}-1.ppm").read_bytes()
        merged = (folder / f"merged-{page}.ppm").read_bytes()
        assert original == merged, f"Rasterized page {page} differs from its single-page source"
        pixels = original.split(b"\n", 3)[3]
        assert 0 in pixels and 255 in pixels, "Expected black drawing and white paper"
        print(f"PASS page {page}: all {len(pixels) // 3} RGB pixels match its original", file=log)


runtime = output_dir / "runtime"
runtime.mkdir(exist_ok=True)
pdf_dir = output_dir / "pdf-comparison"
pdf_dir.mkdir(exist_ok=True)
build_env = os.environ.copy()
build_env.setdefault("CARGO_TARGET_DIR", str(output_dir / "target"))
with tempfile.TemporaryDirectory(prefix="probe-", dir=output_dir) as work, log_file.open("w", encoding="utf-8") as log:
    crate = Path(work)
    (crate / "src").mkdir()
    for name in ("Cargo.toml", "Cargo.lock"):
        shutil.copy2(harness / name, crate / name)
    (crate / "src/lib.rs").write_text("use lopdf::{Document, Object, ObjectId};\n" + pdf + "\n" + pdf_tests + agy + "\nmod autosave;\n", encoding="utf-8")
    (crate / "src/autosave.rs").write_text(backup, encoding="utf-8")
    (crate / "dummy.rs").write_text(dummy_cli, encoding="utf-8")
    exe = ".exe" if os.name == "nt" else ""
    subprocess.run(["rustc", "--edition=2021", "dummy.rs", "-o", "agy" + exe], cwd=crate, env=build_env,
                   stdout=log, stderr=log, check=True)
    build = subprocess.run(["cargo", "test", "--locked", "--lib", "--no-run", "-j", "2", "--message-format=json-render-diagnostics"],
                           cwd=crate, env=build_env, encoding="utf-8", stdout=subprocess.PIPE, stderr=log)
    if build.returncode:
        sys.exit(build.returncode)
    artifacts = [json.loads(line) for line in build.stdout.splitlines()]
    binary = next(item["executable"] for item in artifacts if item.get("reason") == "compiler-artifact"
                  and item.get("profile", {}).get("test") and item.get("executable"))
    # Keep the substitute beside the test executable and exclude the user's agy from PATH.
    probe = crate / ("probe" + exe)
    shutil.copy2(binary, probe)
    env = {**build_env, "PATH": str(crate), "TMPDIR": str(runtime), "TEMP": str(runtime), "TMP": str(runtime),
           "YUANQIN_AUDIT_PDF_DIR": str(pdf_dir)}
    run = subprocess.run([str(probe), "--nocapture", "--test-threads=1"], cwd=crate, env=env, stdout=log, stderr=log)
    if run.returncode:
        sys.exit(run.returncode)
    compare_rasters(pdf_dir, log)
print(f"Native checks passed. Log: {log_file}")
