import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  UploadProgressContent,
  applyUploadProgress,
  createUploadItems,
  progressPercent,
  skipWaitingUploads,
  stripFileNamePrefix,
  uploadItemErrorMessage,
  uploadItemPercent,
  uploadOverallPercent,
  uploadStatusLabel,
  uploadSummary,
} from "./upload-progress";

describe("upload progress state", () => {
  test("tracks waiting, uploading, processing, complete and error states", () => {
    const files = [
      new File([new Uint8Array(10)], "first.bin"),
      new File([new Uint8Array(10)], "second.bin"),
      new File([new Uint8Array(4)], "third.bin"),
    ];
    let items = createUploadItems(files);
    expect(items.map((item) => item.phase)).toEqual(["waiting", "waiting", "waiting"]);
    expect(uploadStatusLabel(items[0]!)).toBe("Waiting");
    expect(uploadOverallPercent(items)).toBe(0);
    expect(uploadSummary(items)).toEqual({
      completed: 0,
      failed: 0,
      skipped: 0,
      active: true,
      total: 3,
    });

    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "uploading",
      loaded: 4,
      total: 10,
    });
    expect(uploadStatusLabel(items[0]!)).toBe("Uploading… 40%");
    expect(uploadItemPercent(items[0]!)).toBe(40);
    expect(uploadOverallPercent(items)).toBe(16);

    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "uploading",
      loaded: 10,
      total: 10,
    });
    expect(uploadStatusLabel(items[0]!)).toBe("Processing…");

    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "complete",
      loaded: 10,
      total: 10,
    });
    expect(uploadStatusLabel(items[0]!)).toBe("Uploaded");
    expect(uploadItemPercent(items[0]!)).toBe(100);

    items = applyUploadProgress(items, {
      index: 1,
      file: files[1]!,
      phase: "error",
      loaded: 3,
      total: 10,
      message: "second.bin: Not enough storage space.",
    });
    expect(uploadStatusLabel(items[1]!)).toBe("Failed");
    expect(items[1]!.message).toContain("storage space");
    expect(uploadStatusLabel(items[2]!)).toBe("Waiting");

    items = skipWaitingUploads(items);
    expect(uploadStatusLabel(items[2]!)).toBe("Not uploaded");
    expect(uploadSummary(items)).toEqual({
      completed: 1,
      failed: 1,
      skipped: 1,
      active: false,
      total: 3,
    });
  });
  test("renders intermediate progress markup with accessible progress bars", () => {
    const files = [
      new File([new Uint8Array(10)], "first.bin"),
      new File([new Uint8Array(10)], "second.bin"),
    ];
    let items = createUploadItems(files);
    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "uploading",
      loaded: 4,
      total: 10,
    });
    const html = renderToStaticMarkup(<UploadProgressContent items={items} />);
    expect(html).toContain("first.bin");
    expect(html).toContain("second.bin");
    expect(html).toContain("Uploading… 40%");
    expect(html).toContain("Sending to server");
    expect(html).toContain("Waiting to upload");
    expect(html).toContain("Overall upload progress");
    expect(html).toContain("0 of 2 uploaded");
    expect(html).toContain('aria-valuenow="40"');
  });
  test("handles zero-byte files and empty selections", () => {
    const files = [new File([], "empty.txt"), new File([], "also-empty.txt")];
    let items = createUploadItems(files);
    expect(progressPercent(0, 0)).toBe(0);
    expect(uploadOverallPercent([])).toBe(0);
    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "complete",
      loaded: 0,
      total: 0,
    });
    expect(uploadStatusLabel(items[0]!)).toBe("Uploaded");
    expect(uploadItemPercent(items[0]!)).toBe(100);
    expect(uploadOverallPercent(items)).toBe(50);
    expect(uploadOverallPercent(skipWaitingUploads(items))).toBe(50);
    expect(
      uploadOverallPercent(
        applyUploadProgress(items, {
          index: 1,
          file: files[1]!,
          phase: "error",
          loaded: 0,
          total: 0,
          message: "failed",
        }),
      ),
    ).toBe(50);
    items = applyUploadProgress(items, {
      index: 1,
      file: files[1]!,
      phase: "uploading",
      loaded: 0,
      total: 0,
    });
    expect(uploadStatusLabel(items[1]!)).toBe("Uploading…");
  });
  test("keeps overall progress below 100% while empty files are still pending", () => {
    const files = [new File([new Uint8Array(10)], "ten.bin"), new File([], "empty.txt")];
    let items = createUploadItems(files);
    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "complete",
      loaded: 10,
      total: 10,
    });
    expect(uploadOverallPercent(items)).toBe(90);
    items = applyUploadProgress(items, {
      index: 1,
      file: files[1]!,
      phase: "complete",
      loaded: 0,
      total: 0,
    });
    expect(uploadOverallPercent(items)).toBe(100);
  });
  test("strips redundant filename prefixes from inline error messages", () => {
    const longName = "修复积分订单未记录订单金额_261228142715.xlsx";
    const reason = "A file with this name already exists. Rename it or use Replace file.";
    expect(stripFileNamePrefix(`${longName}: ${reason}`, longName)).toBe(reason);
    expect(stripFileNamePrefix(reason, longName)).toBe(reason);
    expect(stripFileNamePrefix(`${longName}:   `, longName)).toBe(`${longName}:   `);
    expect(stripFileNamePrefix(`${longName}: ${reason}`)).toBe(`${longName}: ${reason}`);

    const file = new File([new Uint8Array(1024)], longName);
    let items = createUploadItems([file]);
    expect(uploadItemErrorMessage(items[0]!)).toBeUndefined();
    items = applyUploadProgress(items, {
      index: 0,
      file,
      phase: "error",
      loaded: 1024,
      total: 1024,
      message: `${longName}: ${reason}`,
    });
    expect(uploadItemErrorMessage(items[0]!)).toBe(reason);
  });
  test("renders failed long-filename uploads without duplicating prefix or redundant byte ratio", () => {
    const longName = "修复积分订单未记录订单金额_261228142715.xlsx";
    const reason = "A file with this name already exists. Rename it or use Replace file.";
    const fullBytes = 166810;
    const file = new File([new Uint8Array(fullBytes)], longName);
    let items = createUploadItems([file]);
    items = applyUploadProgress(items, {
      index: 0,
      file,
      phase: "error",
      loaded: fullBytes,
      total: fullBytes,
      message: `${longName}: ${reason}`,
    });
    const html = renderToStaticMarkup(<UploadProgressContent items={items} />);
    expect(html).toContain(`title="${longName}"`);
    expect(html).toContain("truncate");
    expect(html).toContain("min-w-0");
    expect(html).toContain(`role="alert"`);
    expect(html).toContain(reason);
    expect(html).not.toContain(`${longName}: ${reason}`);
    expect(html).toContain("bg-destructive");
    expect(html).toContain("162.9 KiB");
    expect(html).not.toContain("162.9 KiB / 162.9 KiB");

    const partial = applyUploadProgress(createUploadItems([file]), {
      index: 0,
      file,
      phase: "error",
      loaded: 1024,
      total: fullBytes,
      message: `${longName}: Upload interrupted.`,
    });
    const partialHtml = renderToStaticMarkup(<UploadProgressContent items={partial} />);
    expect(partialHtml).toContain("1 KiB / 162.9 KiB");
  });
  test("marks overall progress bar destructive when all uploads fail", () => {
    const files = [
      new File([new Uint8Array(10)], "a.bin"),
      new File([new Uint8Array(10)], "b.bin"),
    ];
    let items = createUploadItems(files);
    items = applyUploadProgress(items, {
      index: 0,
      file: files[0]!,
      phase: "error",
      loaded: 10,
      total: 10,
      message: "a.bin: Failed",
    });
    items = applyUploadProgress(items, {
      index: 1,
      file: files[1]!,
      phase: "error",
      loaded: 0,
      total: 10,
      message: "b.bin: Failed",
    });
    const html = renderToStaticMarkup(<UploadProgressContent items={items} />);
    const overallIndex = html.indexOf('aria-label="Overall upload progress"');
    expect(overallIndex).toBeGreaterThan(-1);
    const overallTag = html.slice(
      html.lastIndexOf("<div", overallIndex),
      html.indexOf(">", overallIndex) + 1,
    );
    expect(overallTag).toContain("bg-destructive");
  });
});
