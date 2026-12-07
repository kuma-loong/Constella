//! Node-wide CPU and RAM from procfs. File handles and line storage survive each tick.
use constella_protocol::HostMetrics;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Seek};

#[derive(Default)]
pub struct HostSampler {
    stat: Option<BufReader<File>>,
    meminfo: Option<BufReader<File>>,
    previous: Option<[u64; 8]>,
    line: String,
}

fn rewind<'a>(
    slot: &'a mut Option<BufReader<File>>,
    path: &str,
) -> io::Result<&'a mut BufReader<File>> {
    if slot.is_none() {
        *slot = Some(BufReader::with_capacity(512, File::open(path)?));
    }
    let reader = slot.as_mut().unwrap();
    reader.rewind()?;
    Ok(reader)
}

fn counters(line: &str) -> Option<[u64; 8]> {
    let mut fields = line.split_ascii_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    let mut values = [0; 8];
    for (index, value) in values.iter_mut().enumerate() {
        match fields.next() {
            Some(field) => *value = field.parse().ok()?,
            None if index >= 4 => break, // Older kernels have fewer trailing counters.
            None => return None,
        }
    }
    Some(values)
}

fn percent(before: [u64; 8], after: [u64; 8]) -> Option<f64> {
    let mut total = 0u64;
    let mut busy = 0u64;
    for (i, (old, new)) in before.into_iter().zip(after).enumerate() {
        let ticks = new.checked_sub(old)?;
        total = total.checked_add(ticks)?;
        if i != 3 && i != 4 {
            // htop summary excludes idle and iowait.
            busy += ticks;
        }
    }
    (total > 0).then(|| 100.0 * busy as f64 / total as f64)
}

fn memory(reader: &mut impl BufRead, line: &mut String) -> Option<(u64, u64)> {
    let (mut total, mut available) = (None, None);
    loop {
        line.clear();
        if reader.read_line(line).ok()? == 0 {
            return None;
        }
        let mut fields = line.split_ascii_whitespace();
        let target = match fields.next() {
            Some("MemTotal:") => &mut total,
            Some("MemAvailable:") => &mut available,
            _ => continue,
        };
        *target = Some(fields.next()?.parse::<u64>().ok()?);
        if fields.next() != Some("kB") {
            return None;
        }
        if let (Some(t), Some(a)) = (total, available) {
            return (t > 0 && a <= t).then(|| (t - a, t));
        }
    }
}

impl HostSampler {
    pub fn sample(&mut self) -> HostMetrics {
        self.line.clear();
        let current = rewind(&mut self.stat, "/proc/stat")
            .and_then(|r| r.read_line(&mut self.line))
            .ok()
            .and_then(|_| counters(&self.line));
        if current.is_none() {
            self.stat = None;
        }
        let cpu_percent = self.previous.zip(current).and_then(|(a, b)| percent(a, b));
        self.previous = current;
        let ram = rewind(&mut self.meminfo, "/proc/meminfo")
            .ok()
            .and_then(|r| memory(r, &mut self.line));
        if ram.is_none() {
            self.meminfo = None;
        }
        // SAFETY: sysconf takes a constant selector and has no pointer arguments.
        let cores = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
        HostMetrics {
            cpu_percent,
            cpu_cores: u32::try_from(cores).ok().filter(|n| *n > 0),
            memory_used_mb: ram.map(|(u, _)| u as f64 / 1024.0),
            memory_total_mb: ram.map(|(_, t)| t as f64 / 1024.0),
            memory_percent: ram.map(|(u, t)| 100.0 * u as f64 / t as f64),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_excludes_wait_counts_steal_and_never_double_counts_guest() {
        let new = counters("cpu 10 4 3 70 10 1 1 1 8 2").unwrap();
        assert_eq!(percent([0; 8], new), Some(20.0));
        assert_eq!(percent(new, new), None);
        assert_eq!(percent(new, [0; 8]), None);
    }

    #[test]
    fn ram_uses_available_and_handles_missing_or_invalid_data() {
        let read = |s: &str| memory(&mut s.as_bytes(), &mut String::new());
        assert_eq!(
            read("MemFree: 2 kB\nMemAvailable: 30 kB\nMemTotal: 100 kB\n"),
            Some((70, 100))
        );
        assert_eq!(read("MemTotal: 100 kB\n"), None);
        assert_eq!(read("MemTotal: 1 kB\nMemAvailable: 2 kB\n"), None);
    }
}
