//! One strict way to tell whether a running process is a configured MCP server, shared by the chats' and the
//! terminal agents' hibernation. Deliberately biased to "not an MCP server" (which only keeps an agent awake,
//! never kills anything): a process is a server only when its whole argv is exactly a configured server's
//! command line, apart from a few known launcher expansions. Nothing about options or their values is ever
//! interpreted, so an unrelated process that shares a port, a folder or a word with a server is not taken for it.

const QUOTES: [char; 2] = ['"', '\''];

/// The last path component of an argument, quotes trimmed.
fn file_name(arg: &str) -> &str {
    arg.trim().trim_matches(QUOTES).rsplit(['/', '\\']).next().unwrap_or("")
}

/// The program of an argv0 or a configured command: file name, lowercase, no `.exe` / `.cmd`.
pub(crate) fn program_name(arg: &str) -> String {
    let name = file_name(arg).to_lowercase();
    name.strip_suffix(".exe").or_else(|| name.strip_suffix(".cmd")).unwrap_or(&name).to_string()
}

/// Flowcode's own MCP server: `node` running exactly `flowcode-mcp.cjs` as its script (the first argument).
pub(crate) fn is_flowcode_server(argv: &[String]) -> bool {
    let [program, script, ..] = argv else { return false };
    program_name(program) == "node" && file_name(script) == "flowcode-mcp.cjs"
}

/// The script a launcher's own `node` re-exec runs (`node <dir>/npx-cli.js <args>`).
fn launcher_script(command: &str) -> Option<&'static str> {
    match command {
        "npx" => Some("npx-cli.js"),
        "npm" => Some("npm-cli.js"),
        "pnpm" => Some("pnpm.cjs"),
        _ => None,
    }
}

/// Whether `argv` is exactly `command` + `args`: the program's name equals the command's, and the
/// arguments equal the configured ones, same count, same order, each whole.
fn exact(argv: &[String], command: &str, args: &[String]) -> bool {
    let Some((program, rest)) = argv.split_first() else { return false };
    program_name(program) == command && rest == args
}

/// Whether `argv` is `cmd <switches> /c "<command> <args>"` with the line escaped for cmd, as agents start `.cmd`
/// shims (Claude Code: `cmd /d /e:on /v:off /s /c "npx ^"@scope/pkg^""`). Splitting such a line back into arguments
/// is ambiguous, so it is compared as a whole, without its carets and quotes: anything added to it is a difference.
fn escaped_cmd_line(argv: &[String], command: &str, args: &[String]) -> bool {
    let Some((program, rest)) = argv.split_first() else { return false };
    if program_name(program) != "cmd" {
        return false;
    }
    let Some(at) = rest.iter().position(|a| a.eq_ignore_ascii_case("/c")) else { return false };
    if !rest[..at].iter().all(|a| ["/d", "/s", "/e:on", "/v:off"].contains(&a.to_lowercase().as_str())) {
        return false;
    }
    let plain = |s: &str| s.replace(['^', '"'], "");
    let line = plain(&rest[at + 1..].join(" "));
    let (first, tail) = line.trim().split_once(' ').unwrap_or((line.trim(), ""));
    program_name(first) == command && tail == plain(&args.join(" "))
}

/// Whether `argv` is the configured server `def` (its command, then its arguments), either exactly or through
/// one of the known launcher expansions:
/// - `cmd /c <command> <args>` (Windows runs `.cmd` shims through cmd) for the launchers `npx`, `npm`, `pnpm`, `bunx`, `uvx`,
///   also with the line escaped (`escaped_cmd_line`);
/// - `node <dir>/npx-cli.js <args>` (the launcher re-executing itself) for `npx`, `npm`, `pnpm` with their own script.
///
/// The configured arguments must always be the exact tail. Anything else, including an extra trailing
/// argument, is not it.
pub(crate) fn matches_configured(argv: &[String], def: &[String]) -> bool {
    let Some((command, args)) = def.split_first() else { return false };
    let command = program_name(command);
    if command.is_empty() {
        return false;
    }
    if exact(argv, &command, args) {
        return true;
    }
    if !matches!(command.as_str(), "npx" | "npm" | "pnpm" | "bunx" | "uvx") {
        return false;
    }
    // `cmd /c <command> <args>`.
    if let [program, flag, rest @ ..] = argv {
        if program_name(program) == "cmd" && flag.eq_ignore_ascii_case("/c") && exact(rest, &command, args) {
            return true;
        }
    }
    if escaped_cmd_line(argv, &command, args) {
        return true;
    }
    // `node <dir>/<launcher script> <args>`.
    if let (Some(script), [program, first, rest @ ..]) = (launcher_script(&command), argv) {
        return program_name(program) == "node" && file_name(first) == script && rest == args;
    }
    false
}

/// Whether `argv` is Flowcode's server or any of the configured ones.
pub(crate) fn is_mcp_server(argv: &[String], configured: &[Vec<String>]) -> bool {
    is_flowcode_server(argv) || configured.iter().any(|def| matches_configured(argv, def))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| i.to_string()).collect()
    }

    #[test]
    fn an_exact_configured_command_line_matches() {
        let def = s(&["C:\\bin\\my-mcp.exe", "--stdio", "--root", "C:\\repo"]);
        assert!(matches_configured(&s(&["my-mcp", "--stdio", "--root", "C:\\repo"]), &def));
        assert!(matches_configured(&s(&["D:\\other\\MY-MCP.EXE", "--stdio", "--root", "C:\\repo"]), &def));
        assert!(matches_configured(&s(&["my-mcp"]), &s(&["my-mcp"])));
    }

    #[test]
    fn anything_but_the_exact_arguments_is_not_the_server() {
        let def = s(&["node", "server.js", "--port", "3000"]);
        assert!(matches_configured(&s(&["node", "server.js", "--port", "3000"]), &def));
        // An extra trailing argument, a missing one, another order, another script.
        assert!(!matches_configured(&s(&["node", "server.js", "--port", "3000", "--verbose"]), &def));
        assert!(!matches_configured(&s(&["node", "server.js", "--port"]), &def));
        assert!(!matches_configured(&s(&["node", "--port", "3000", "server.js"]), &def));
        assert!(!matches_configured(&s(&["node", "other.js", "--port", "3000"]), &def));
        assert!(!matches_configured(&s(&[]), &def));
        assert!(!matches_configured(&s(&["node"]), &[]));
    }

    #[test]
    fn a_dev_server_sharing_a_port_or_a_folder_is_not_a_server() {
        let port = s(&["npx", "-y", "@scope/server", "--port", "3000"]);
        assert!(!matches_configured(&s(&["pwsh", "-Command", "npm run dev -- --port 3000"]), &port));
        assert!(!matches_configured(&s(&["node", "dev.js", "--port", "3000"]), &port));
        let root = s(&["tool", "--root", "C:\\repo"]);
        assert!(!matches_configured(&s(&["vite", "--root", "C:\\repo"]), &root));
        assert!(!matches_configured(&s(&["tool", "--root", "C:\\repo", "--watch"]), &root));
    }

    #[test]
    fn arguments_are_compared_whole_so_a_path_with_spaces_is_one() {
        let def = s(&["node", "C:\\tools\\mcp server.cjs"]);
        assert!(matches_configured(&s(&["node", "C:\\tools\\mcp server.cjs"]), &def));
        assert!(!matches_configured(&s(&["C:\\tools\\mcp", "server.cjs"]), &def));
        assert!(!matches_configured(&s(&["node", "C:\\tools\\mcp", "server.cjs"]), &def));
    }

    #[test]
    fn a_loader_in_front_of_a_script_is_not_a_server() {
        let def = s(&["node", "./mcp.mjs"]);
        assert!(!matches_configured(&s(&["node", "--loader", "./loader.mjs", "./mcp.mjs"]), &def));
        assert!(matches_configured(&s(&["node", "./mcp.mjs"]), &def));
    }

    #[test]
    fn known_launcher_expansions_keep_the_exact_tail() {
        let def = s(&["npx", "-y", "@scope/pkg"]);
        assert!(matches_configured(&s(&["cmd", "/c", "npx", "-y", "@scope/pkg"]), &def));
        assert!(matches_configured(&s(&["C:\\Windows\\System32\\cmd.exe", "/C", "npx.cmd", "-y", "@scope/pkg"]), &def));
        assert!(matches_configured(&s(&["node", "C:\\nvm\\node_modules\\npm\\bin\\npx-cli.js", "-y", "@scope/pkg"]), &def));
        // An extra trailing argument, another script, another wrapper, or a non-launcher command: not it.
        assert!(!matches_configured(&s(&["node", "C:\\nvm\\npx-cli.js", "-y", "@scope/pkg", "--x"]), &def));
        assert!(!matches_configured(&s(&["node", "C:\\nvm\\evil.js", "-y", "@scope/pkg"]), &def));
        assert!(!matches_configured(&s(&["cmd", "/c", "npx", "-y", "@scope/pkg", "&&", "dev"]), &def));
        assert!(!matches_configured(&s(&["sh", "-c", "npx -y @scope/pkg"]), &def));
        let node_def = s(&["node", "server.js"]);
        assert!(!matches_configured(&s(&["cmd", "/c", "node", "server.js"]), &node_def));
    }

    #[test]
    fn a_line_escaped_for_cmd_is_the_server_only_as_a_whole() {
        let cmd = |line: &[&str]| s(&[&["C:\\Windows\\system32\\cmd.exe", "/d", "/e:on", "/v:off", "/s", "/c"], line].concat());
        let def = s(&["npx", "@playwright/mcp@latest"]);
        // As Windows splits `"npx ^"@playwright/mcp@latest^""`, and with the quotes kept.
        assert!(matches_configured(&cmd(&["npx ^@playwright/mcp@latest^"]), &def));
        assert!(matches_configured(&cmd(&["\"npx ^\"@playwright/mcp@latest^\"\""]), &def));
        let two = s(&["npx", "-y", "@scope/pkg"]);
        assert!(matches_configured(&cmd(&["npx ^-y^", "^@scope/pkg^"]), &two));
        assert!(matches_configured(&cmd(&["C:\\nvm\\npx.cmd ^-y^ ^@scope/pkg^"]), &two));
        // Something more, something else, another switch, a program that is no launcher.
        assert!(!matches_configured(&cmd(&["npx ^@playwright/mcp@latest^ && npm run dev"]), &def));
        assert!(!matches_configured(&cmd(&["npx ^vite^"]), &def));
        assert!(!matches_configured(&cmd(&["npm run dev"]), &def));
        assert!(!matches_configured(&s(&["cmd", "/k", "/c", "npx ^@playwright/mcp@latest^"]), &def));
        assert!(!matches_configured(&cmd(&["node ^server.js^"]), &s(&["node", "server.js"])));
    }

    #[test]
    fn the_flowcode_server_is_node_running_exactly_its_script() {
        assert!(is_flowcode_server(&s(&["node", "C:\\app\\resources\\flowcode-mcp.cjs"])));
        assert!(is_flowcode_server(&s(&["/usr/bin/node", "/opt/flowcode/flowcode-mcp.cjs", "--x"])));
        // Mentioned elsewhere, another file, another program: no.
        assert!(!is_flowcode_server(&s(&["node", "dev.js", "--note", "flowcode-mcp.cjs"])));
        assert!(!is_flowcode_server(&s(&["node", "flowcode-mcp.cjs.bak"])));
        assert!(!is_flowcode_server(&s(&["node", "my-flowcode-mcp.cjs"])));
        assert!(!is_flowcode_server(&s(&["python", "flowcode-mcp.cjs"])));
        assert!(!is_flowcode_server(&s(&["node"])));
    }
}
