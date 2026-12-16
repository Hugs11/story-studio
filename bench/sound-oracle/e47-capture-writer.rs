// Copier ce module et sa fixture dans git archive 05b43bc8 (capture-e47.mjs).
#[test]
#[ignore = "ecrit la reference : uniquement dans git archive 05b43bc8, jamais sur la tete"]
fn write_e47_reference_dump() {
    let target = std::env::var_os("E47_REFERENCE_OUT").expect("E47_REFERENCE_OUT");
    let scratch = Scratch::new("e47-capture");
    let ffmpeg = get_ffmpeg_path().unwrap();
    let sha = format!("{:x}", Sha256::digest(fs::read(&ffmpeg).unwrap()));
    let reference = collect_reference(&scratch.root, false, &ffmpeg);
    let indexed = std::collections::BTreeMap::from([(sha, reference)]);
    fs::write(
        target,
        serde_json::to_string_pretty(&indexed).unwrap() + "\n",
    )
    .unwrap();
}

