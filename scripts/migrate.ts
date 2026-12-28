import {
  MigrationError,
  DavoraClient,
  exportArchive,
  importArchive,
  verifyArchiveFile,
} from "./migrate/lib.ts";

type Args = Record<string, string | boolean | string[]>;

function parseArgs(argv: string[]): { command: string; flags: Args } {
  const [command = "help", ...rest] = argv;
  const flags: Args = {};
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) throw new MigrationError(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (["insecure", "skip-target-backup", "help"].includes(key)) {
      flags[key] = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new MigrationError(`Missing value for --${key}`);
    if (key === "header") {
      const existing = flags.header;
      flags.header = Array.isArray(existing)
        ? [...existing, value]
        : existing
          ? [String(existing), value]
          : [value];
    } else {
      flags[key] = value;
    }
    index++;
  }
  return { command, flags };
}

function requireFlag(flags: Args, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || !value)
    throw new MigrationError(`Missing required option --${name}`);
  return value;
}

function connect(flags: Args): DavoraClient {
  const url = requireFlag(flags, "url");
  const user = requireFlag(flags, "user");
  const password =
    typeof flags.password === "string" && flags.password
      ? flags.password
      : process.env.DAVORA_MIGRATE_PASSWORD;
  if (!password) throw new MigrationError("Provide --password or set DAVORA_MIGRATE_PASSWORD");
  const headers: Record<string, string> = {};
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  const rawHeaders = Array.isArray(flags.header)
    ? flags.header
    : typeof flags.header === "string"
      ? [flags.header]
      : [];
  for (const raw of rawHeaders) {
    const separator = raw.indexOf(":");
    if (separator < 1) throw new MigrationError("--header requires NAME:VALUE");
    headers[raw.slice(0, separator).trim()] = raw.slice(separator + 1).trim();
  }
  return new DavoraClient(url, user, password, flags.insecure === true, headers);
}

function usage(): string {
  return `Usage: bun run migrate <command> [options]

Commands:
  export  --url URL --user USER --password PASS --output FILE [--insecure] [--source-label LABEL] [--header NAME:VALUE ...]
          Pause writes, snapshot metadata and objects, create a verified archive, then resume writes.
  verify  --input FILE
          Verify archive format, metadata preflight, object sizes and SHA-256 checksums locally.
  import  --url URL --user USER --password PASS --input FILE [--insecure] [--backup FILE] [--skip-target-backup] [--header NAME:VALUE ...]
          Back up an empty target, preflight and upload a verified archive, verify objects and switch atomically.
          Re-run the same command to resume an interrupted import session.
  status  --url URL --user USER --password PASS [--insecure]
  unfreeze --url URL --user USER --password PASS [--insecure]
  cancel  --url URL --user USER --password PASS --session ID [--insecure]

Set DAVORA_MIGRATE_PASSWORD instead of --password to keep it out of shell history.
CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are sent as Cloudflare Access service token headers
when both are set; repeat --header NAME:VALUE for other protected endpoints (avoid secrets in history).
`;
}

async function main(): Promise<void> {
  if (process.argv[2] === "--help" || process.argv[2] === "-h") {
    process.stdout.write(usage());
    return;
  }
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    process.stdout.write(usage());
    return;
  }
  if (command === "verify") {
    const input = requireFlag(flags, "input");
    const archive = await verifyArchiveFile(input);
    console.log(
      `OK: archive ${archive.manifest.archiveId} verified (${archive.manifest.stats.users} users, ${archive.manifest.stats.files} files, ${archive.manifest.stats.totalBytes} bytes, ${archive.manifest.objects.length} objects, sha256 ${archive.manifestSha256.slice(0, 16)}...)`,
    );
    return;
  }
  if (command === "export") {
    const output = requireFlag(flags, "output");
    const client = connect(flags);
    await client.login();
    const result = await exportArchive(client, output, {
      sourceLabel: typeof flags["source-label"] === "string" ? flags["source-label"] : null,
      log: (line) => console.log(line),
    });
    console.log(
      `OK: exported archive ${result.path} (${result.manifest.stats.users} users, ${result.manifest.stats.files} files, ${result.manifest.stats.totalBytes} bytes, ${result.manifest.objects.length} objects)`,
    );
    return;
  }
  if (command === "import") {
    const input = requireFlag(flags, "input");
    const client = connect(flags);
    await client.login();
    try {
      const result = await importArchive(client, input, {
        backupPath: typeof flags.backup === "string" ? flags.backup : undefined,
        skipTargetBackup: flags["skip-target-backup"] === true,
        log: (line) => console.log(line),
      });
      console.log(
        `OK: imported archive into target (session ${result.sessionId})${result.backupPath ? `; target backup: ${result.backupPath}` : ""}`,
      );
    } catch (error) {
      if (error instanceof MigrationError && error.sessionId)
        console.error(
          `Import interrupted for session ${error.sessionId}. Target remains frozen and unchanged; re-run the same import command to resume, or cancel the session with: bun run migrate cancel --session ${error.sessionId} --url ... --user ...`,
        );
      throw error;
    }
    return;
  }
  if (command === "status") {
    const client = connect(flags);
    await client.login();
    const response = await client.json("GET", "/api/v1/admin/migration/status", {
      allowStatus: [200],
    });
    console.log(JSON.stringify(response.body, null, 2));
    return;
  }
  if (command === "unfreeze") {
    const client = connect(flags);
    await client.login();
    const response = await client.json("POST", "/api/v1/admin/migration/unfreeze", {
      body: {},
      allowStatus: [200, 409],
    });
    if (response.status !== 200)
      throw client.responseError("POST", "/api/v1/admin/migration/unfreeze", response);
    console.log("OK: writes resumed");
    return;
  }
  if (command === "cancel") {
    const sessionId = requireFlag(flags, "session");
    const client = connect(flags);
    await client.login();
    await client.json(
      "DELETE",
      `/api/v1/admin/migration/import/sessions/${encodeURIComponent(sessionId)}`,
      { allowStatus: [204] },
    );
    console.log(
      `OK: cancelled import session ${sessionId}; uploaded objects removed and writes resumed`,
    );
    return;
  }
  throw new MigrationError(`Unknown command: ${command}\n\n${usage()}`);
}

main().catch((error) => {
  if (error instanceof MigrationError) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  } else {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
});
