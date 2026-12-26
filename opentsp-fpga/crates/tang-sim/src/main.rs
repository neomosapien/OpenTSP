//! `tang-sim PROFILE PACKAGE [--late N] [--drop-writes] [--dump FILE] COUNT TOKEN...`: run the prompt tokens, then generate greedily
//! until COUNT tokens or the end-of-text token. Prints the generated tokens and the totals. `--dump` writes the residual stream,
//! the matrix input and the results after every stage.
use std::io::Write;
use std::path::Path;
use tang_sim::Board;

const END_OF_TEXT: u64 = 50256;

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let mut next = |what: &str| args.next().ok_or(format!("missing {what}"));
    let (profile, package) = (next("PROFILE")?, next("PACKAGE")?);
    let number = |s: String| s.parse::<u64>().map_err(|e| format!("{s}: {e}"));
    let (mut late, mut drop_writes, mut dump) = (0, false, None);
    let count = loop {
        let a = next("COUNT")?;
        match a.as_str() {
            "--late" => late = number(next("cycles")?)?,
            "--drop-writes" => drop_writes = true,
            "--dump" => {
                let path = next("FILE")?;
                dump = Some(std::fs::File::create(&path).map_err(|e| format!("{path}: {e}"))?);
            }
            _ => break number(a)?,
        }
    };
    let prompt = args.map(number).collect::<Result<Vec<_>, _>>()?;
    let (&last, before) = prompt.split_last().ok_or("missing TOKEN")?;
    let mut board = Board::new(Path::new(&profile), Path::new(&package))?;
    (board.fault.late, board.fault.drop_writes) = (late, drop_writes);
    let mut after = |b: &Board, name: &str, layer: u64| -> Result<(), String> {
        let Some(f) = &mut dump else { return Ok(()) };
        let mut bytes = format!("{name:12}{layer:4}").into_bytes();
        for slice in (0..12).chain(44..56) {
            for address in 0..256 {
                bytes.extend(b.sram(slice, address)?);
            }
        }
        f.write_all(&bytes).map_err(|e| e.to_string())
    };
    for (i, &t) in before.iter().enumerate() {
        board.token(t, i as u64, false, &mut after)?;
    }
    let (mut token, mut position, mut out) = (last, before.len() as u64, Vec::new());
    let at_prompt = board.totals;
    while (out.len() as u64) < count && position < board.positions {
        token = board.token(token, position, true, &mut after)?.ok_or("the program returned no token")?;
        position += 1;
        out.push(token);
        if token == END_OF_TEXT {
            break;
        }
    }
    println!("tokens {}", out.iter().map(u64::to_string).collect::<Vec<_>>().join(" "));
    println!("prompt {at_prompt:?}");
    println!("total {:?}", board.totals);
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("tang-sim: {e}");
        std::process::exit(1);
    }
}
