// Log levels, targets and line layout for stdout and the log file.

const GREY: &str = "\x1b[90m";
const RESET: &str = "\x1b[0m";
const LEVEL_WIDTH: usize = "WARNING".len();
const MAX_FILE_SIZE: u128 = 5_000_000;

fn level_label(level: log::Level) -> &'static str {
    match level {
        log::Level::Error => "ERROR",
        log::Level::Warn => "WARNING",
        log::Level::Info => "INFO",
        log::Level::Debug => "DEBUG",
        log::Level::Trace => "TRACE",
    }
}

fn level_color(level: log::Level) -> &'static str {
    match level {
        log::Level::Error => "\x1b[31m",
        log::Level::Warn => "\x1b[33m",
        log::Level::Info => "\x1b[32m",
        log::Level::Debug => "\x1b[34m",
        log::Level::Trace => GREY,
    }
}

fn format_log_line(
    out: tauri_plugin_log::fern::FormatCallback<'_>,
    message: &std::fmt::Arguments<'_>,
    record: &log::Record<'_>,
    colored: bool,
) {
    let now = tauri_plugin_log::TimezoneStrategy::UseLocal.get_now();
    let timestamp = format_args!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let label = level_label(record.level());
    let width = LEVEL_WIDTH;
    if colored {
        out.finish(format_args!(
            "{GREY}{timestamp}{RESET} {}{label:>width$}{RESET} {message}",
            level_color(record.level())
        ));
    } else {
        out.finish(format_args!("{timestamp} {label:>width$} {message}"));
    }
}

pub(crate) fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let colored = std::env::var_os("NO_COLOR").is_none();
    tauri_plugin_log::Builder::new()
        .level(if cfg!(debug_assertions) {
            log::LevelFilter::Debug
        } else {
            log::LevelFilter::Info
        })
        .level_for("usdbee::perf", log::LevelFilter::Debug)
        .max_file_size(MAX_FILE_SIZE)
        .clear_format()
        .targets([
            tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout)
                .format(move |out, message, record| format_log_line(out, message, record, colored)),
            tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir { file_name: None })
                .format(|out, message, record| format_log_line(out, message, record, false)),
        ])
        .build()
}
