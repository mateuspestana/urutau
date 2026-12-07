// Autor: Matheus C. Pestana
//! `urutau-sstv`: decodifica SSTV ao vivo.
//!
//! Lê PCM s16le mono do stdin (taxa em `--rate`), alimenta o decodificador do crate `slowrx` e:
//! - grava cada imagem completa em `<out>/img-NNN-<modo>.png`;
//! - escreve uma linha JSON por evento no stdout (a API lê e mostra ao vivo).
//!
//! Como o slowrx original, o decodificador junta o áudio da imagem inteira e só então monta as linhas
//! (corrige a inclinação com a imagem toda). Por isso o progresso ao vivo é o tempo desde o VIS
//! (`seconds` no evento `vis`), e uma imagem cortada pelo fim da passagem precisa de ajuda: no fim do
//! áudio o programa completa com silêncio para fechar a imagem, pinta de preto as linhas que não chegaram
//! e grava `img-NNN-<modo>-parcial.png`.
//!
//! Uso: `urutau-sstv --rate 12000 --out /data/sstv/captura`

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use slowrx::modespec::{for_mode, ChannelLayout};
use slowrx::{SstvDecoder, SstvEvent, SstvImage, SstvMode};

/// Fração mínima da imagem recebida para valer a pena guardar a incompleta.
const MIN_PARTIAL_FRACTION: f64 = 0.15;

struct Args {
    rate: u32,
    out: PathBuf,
}

fn parse_args(argv: &[String]) -> Result<Args, String> {
    let mut rate: Option<u32> = None;
    let mut out: Option<PathBuf> = None;
    let mut it = argv.iter().skip(1);
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().ok_or_else(|| format!("{a}: falta o valor"));
        match a.as_str() {
            "--rate" => rate = Some(val()?.parse().map_err(|_| "--rate inválido".to_string())?),
            "--out" => out = Some(PathBuf::from(val()?)),
            "-h" | "--help" => return Err("uso: urutau-sstv --rate HZ --out DIR".into()),
            other => return Err(format!("argumento desconhecido: {other}")),
        }
    }
    Ok(Args { rate: rate.ok_or("falta --rate")?, out: out.ok_or("falta --out")? })
}

/// Mesmos rótulos do `slowrx-cli` (o enum é `#[non_exhaustive]`).
fn mode_tag(mode: SstvMode) -> &'static str {
    match mode {
        SstvMode::Pd120 => "pd120",
        SstvMode::Pd180 => "pd180",
        SstvMode::Pd240 => "pd240",
        SstvMode::Robot24 => "robot24",
        SstvMode::Robot36 => "robot36",
        SstvMode::Robot72 => "robot72",
        SstvMode::Scottie1 => "scottie1",
        SstvMode::Scottie2 => "scottie2",
        SstvMode::ScottieDx => "scottiedx",
        SstvMode::Martin1 => "martin1",
        SstvMode::Martin2 => "martin2",
        _ => "unknown",
    }
}

/// Duração do áudio de uma imagem, em segundos (o PD leva duas linhas da imagem por linha de rádio).
fn image_seconds(mode: SstvMode) -> f64 {
    let spec = for_mode(mode);
    let frames = match spec.channel_layout {
        ChannelLayout::PdYcbcr => spec.image_lines / 2,
        _ => spec.image_lines,
    };
    f64::from(frames) * spec.line_seconds
}

fn json_str(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn emit(line: &str) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

fn save_png(path: &Path, width: u32, height: u32, pixels: &[[u8; 3]]) -> Result<(), String> {
    let mut buf = Vec::with_capacity(pixels.len() * 3);
    for p in pixels {
        buf.extend_from_slice(p);
    }
    let img: image::RgbImage =
        image::ImageBuffer::from_vec(width, height, buf).ok_or("tamanho de imagem inconsistente")?;
    // grava ao lado e renomeia: a API nunca lê um PNG pela metade
    let tmp = path.with_extension("png.tmp");
    img.save_with_format(&tmp, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Imagem em recepção: modo e quantas amostras (na taxa de entrada) chegaram desde o VIS.
struct InFlight {
    mode: SstvMode,
    samples: u64,
}

struct Station {
    out: PathBuf,
    rate: u32,
    images: u32,
    inflight: Option<InFlight>,
}

impl Station {
    /// Trata os eventos de um bloco. `partial_rows`: no fechamento forçado, linhas recebidas de verdade.
    fn handle(&mut self, events: Vec<SstvEvent>, partial_rows: Option<u32>) -> Result<(), String> {
        for event in events {
            match event {
                SstvEvent::VisDetected { mode, hedr_shift_hz, .. } => {
                    let spec = for_mode(mode);
                    emit(&format!(
                        "{{\"ev\":\"vis\",\"mode\":{},\"width\":{},\"lines\":{},\"seconds\":{:.1},\"shift_hz\":{:.1}}}",
                        json_str(mode_tag(mode)),
                        spec.line_pixels,
                        spec.image_lines,
                        image_seconds(mode),
                        hedr_shift_hz
                    ));
                    self.inflight = Some(InFlight { mode, samples: 0 });
                }
                SstvEvent::ImageComplete { mut image, .. } => {
                    self.images += 1;
                    self.inflight = None;
                    self.save(&mut image, partial_rows)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn save(&self, image: &mut SstvImage, partial_rows: Option<u32>) -> Result<(), String> {
        let tag = mode_tag(image.mode);
        let name = match partial_rows {
            Some(_) => format!("img-{:03}-{tag}-parcial.png", self.images),
            None => format!("img-{:03}-{tag}.png", self.images),
        };
        if let Some(rows) = partial_rows {
            let start = (rows.min(image.height) * image.width) as usize;
            for p in &mut image.pixels[start..] {
                *p = [0, 0, 0];
            }
        }
        save_png(&self.out.join(&name), image.width, image.height, &image.pixels)?;
        emit(&format!(
            "{{\"ev\":\"image\",\"file\":{},\"mode\":{},\"width\":{},\"height\":{},\"partial\":{},\"lines\":{}}}",
            json_str(&name),
            json_str(tag),
            image.width,
            image.height,
            partial_rows.is_some(),
            partial_rows.unwrap_or(image.height).min(image.height)
        ));
        Ok(())
    }

    /// Fim do áudio no meio de uma imagem: completa com silêncio para o decodificador fechá-la.
    fn flush(&mut self, decoder: &mut SstvDecoder) -> Result<(), String> {
        let Some(fl) = self.inflight.as_ref() else { return Ok(()) };
        let total = image_seconds(fl.mode) * f64::from(self.rate);
        let fraction = fl.samples as f64 / total;
        if fraction < MIN_PARTIAL_FRACTION {
            return Ok(());
        }
        let rows = (fraction * f64::from(for_mode(fl.mode).image_lines)).floor() as u32;
        let silence = vec![0.0_f32; 4096];
        // um pouco além do que falta, mais 2 s de folga
        let mut left = (total * (1.05 - fraction.min(1.0)) + f64::from(self.rate) * 2.0) as i64;
        while left > 0 && self.inflight.is_some() {
            let events = decoder.process(&silence);
            self.handle(events, Some(rows))?;
            left -= silence.len() as i64;
        }
        Ok(())
    }
}

fn run(args: &Args) -> Result<u32, String> {
    std::fs::create_dir_all(&args.out).map_err(|e| format!("pasta {}: {e}", args.out.display()))?;
    let mut decoder = SstvDecoder::new(args.rate).map_err(|e| format!("decodificador: {e}"))?;
    let mut st = Station { out: args.out.clone(), rate: args.rate, images: 0, inflight: None };
    let mut stdin = io::stdin().lock();
    let mut raw = vec![0u8; 8192];
    let mut carry: Option<u8> = None;
    let mut samples: Vec<f32> = Vec::with_capacity(4096);

    emit(&format!("{{\"ev\":\"start\",\"rate\":{}}}", args.rate));
    loop {
        let n = match stdin.read(&mut raw) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("stdin: {e}")),
        };
        samples.clear();
        let mut bytes = raw[..n].iter().copied();
        if let Some(lo) = carry.take() {
            if let Some(hi) = bytes.next() {
                samples.push(f32::from(i16::from_le_bytes([lo, hi])) / 32768.0);
            }
        }
        loop {
            match (bytes.next(), bytes.next()) {
                (Some(lo), Some(hi)) => samples.push(f32::from(i16::from_le_bytes([lo, hi])) / 32768.0),
                (Some(lo), None) => {
                    carry = Some(lo);
                    break;
                }
                _ => break,
            }
        }
        if let Some(fl) = st.inflight.as_mut() {
            fl.samples += samples.len() as u64;
        }
        let events = decoder.process(&samples);
        st.handle(events, None)?;
    }
    st.flush(&mut decoder)?;
    emit(&format!("{{\"ev\":\"done\",\"images\":{}}}", st.images));
    Ok(st.images)
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().collect();
    let args = match parse_args(&argv) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    match run(&args) {
        Ok(_) => ExitCode::SUCCESS,
        Err(e) => {
            emit(&format!("{{\"ev\":\"error\",\"msg\":{}}}", json_str(&e)));
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_escapa() {
        assert_eq!(json_str("a\"b\\c\n"), "\"a\\\"b\\\\c\\n\"");
    }

    #[test]
    fn todos_os_modos_tem_rotulo() {
        for m in [
            SstvMode::Pd120,
            SstvMode::Pd180,
            SstvMode::Pd240,
            SstvMode::Robot24,
            SstvMode::Robot36,
            SstvMode::Robot72,
            SstvMode::Scottie1,
            SstvMode::Scottie2,
            SstvMode::ScottieDx,
            SstvMode::Martin1,
            SstvMode::Martin2,
        ] {
            assert_ne!(mode_tag(m), "unknown");
        }
    }

    #[test]
    fn duracao_das_imagens() {
        assert!((image_seconds(SstvMode::Robot36) - 36.0).abs() < 1.0);
        assert!((image_seconds(SstvMode::Pd120) - 126.0).abs() < 2.0);
    }

    #[test]
    fn argumentos() {
        let a: Vec<String> = ["x", "--rate", "12000", "--out", "/tmp/o"].iter().map(|s| s.to_string()).collect();
        let p = parse_args(&a).expect("args");
        assert_eq!(p.rate, 12000);
        assert!(parse_args(&a[..2]).is_err());
    }
}
