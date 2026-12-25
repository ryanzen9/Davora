import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryNotice } from "./shared";

test("query retry inside a credential or grant form cannot submit the form", () => {
  const markup = renderToStaticMarkup(
    <form>
      <QueryNotice pending={false} error={new Error("Unavailable")} retry={() => {}}>
        <span>Directory</span>
      </QueryNotice>
    </form>,
  );
  expect(markup).toMatch(/<button[^>]*type="button"[^>]*>Retry<\/button>/);
  expect(markup).not.toMatch(/<button[^>]*type="submit"/);
});
