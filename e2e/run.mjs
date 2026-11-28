// End-to-end check of the built site (build/site), in a real browser:
//  1. every story composes, captures and plays without a failure;
//  2. every component's Docs tab finds its AndroidX signatures;
//  3. every story's Code tab has its source;
//  4. changing a control produces a new document and a structural diff;
//  5. tapping a host-action story reaches the Actions tab;
//  6. pages (overview, coverage) render;
//  7. each story's static page for search engines (s/<id>/, s/<id>/ru/), sitemap.xml and llms.txt;
//  8. Wear checks (wear.mjs): a flipped control, a pressed button group, a stepped progress,
//     circular progress closing into a full ring at 100%, the curved one's pinch at a 360° sweep.
// Screenshots of every story land in e2e/out/ for review.
//
//   node e2e/run.mjs [--site build/site] [--only <story-id-substring>]
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import AxeBuilder from "@axe-core/playwright";
import { serveSite, stageTools } from "./lib.mjs";
import { wearChecks } from "./wear.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const site = path.resolve(here, "..", opt("--site", "build/site"));
const only = opt("--only", "");
const outDir = path.join(here, "out");
// Visual regression: each story's stage against e2e/baselines/<id>.png. Baselines come from CI
// (Linux), where rendering is the same run to run; elsewhere they are compared only on request.
const baselinesDir = path.join(here, "baselines");
const compareBaselines = args.includes("--compare-baselines") || !!process.env.CI;
const updateBaselines = args.includes("--update-baselines");
// Stories whose drawing follows the clock cannot have a baseline.
const sources = JSON.parse(fs.readFileSync(path.join(site, "data", "sources.json"), "utf8"));
const timeDriven = (fn) =>
  /RemoteTimeVariables|continuousSeconds|animateRemote|remoteSpring/.test(sources[fn]?.code ?? "");
fs.mkdirSync(outDir, { recursive: true });

const { base, close: closeServer } = await serveSite(site);

const failures = [];
let compared = 0;
const fail = (what) => {
  failures.push(what);
  console.log("  FAIL", what);
};

const browser = await chromium.launch();
// A context, not browser.newPage(): the accessibility audit opens pages in it.
// English: the coverage check below reads the page's English summary.
const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, locale: "en-US" });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error") pageErrors.push(m.text());
});

await page.goto(base);
await page.waitForFunction(() => !!window.rcStorybook, null, { timeout: 60000 });
// Text drawn before the fonts arrive uses a fallback face: nothing is compared until they have.
await page.waitForFunction(() => document.body.dataset.fonts === "ready", null, { timeout: 60000 });
const catalog = JSON.parse(await page.evaluate(() => window.rcStorybook.catalog()));
const stories = catalog.components.flatMap((c) => c.stories.map((s) => ({ ...s, component: c })));
console.log(`${catalog.components.length} components, ${stories.length} stories at ${base}`);

// Every story has its Russian name and description, and nothing is translated that is not a story.
{
  const translated = await page.evaluate(() => Object.keys(window.RcI18n.keys.storiesRu));
  const ids = new Set(stories.map((s) => s.id));
  const missing = stories.filter((s) => !translated.includes(s.id)).map((s) => s.id);
  const extra = translated.filter((id) => !ids.has(id));
  if (missing.length || extra.length)
    fail(`web/i18n.js storiesRu: missing ${missing.join(", ") || "none"}; not a story ${extra.join(", ") || "none"}`);
}
// Every arg description has its Russian text (web/i18n.js argDocsRu, by the English text), and
// nothing is translated that no arg says.
{
  const translated = await page.evaluate(() => Object.keys(window.RcI18n.keys.argDocsRu));
  const docs = new Set(stories.flatMap((s) => s.args.map((a) => a.doc)).filter(Boolean));
  if (!docs.size) fail("no arg has a description: the Russian arg-doc check checks nothing");
  const missing = [...docs].filter((d) => !translated.includes(d));
  const extra = translated.filter((d) => !docs.has(d));
  if (missing.length || extra.length)
    fail(`web/i18n.js argDocsRu: missing ${missing.join(" | ") || "none"}; no arg says ${extra.join(" | ") || "none"}`);
}
// Every component has its Russian description (and a Russian title where its title is prose).
// Component titles by language, for the static pages below.
const componentsRu = await page.evaluate(() => window.RcI18n.keys.componentsRu);
const titleIn = (component, lang) => (lang === "ru" && componentsRu[component.id]?.[0]) || component.title;
{
  const translated = componentsRu;
  const ids = new Set(catalog.components.map((c) => c.id));
  const missing = catalog.components.filter((c) => !translated[c.id]?.[1]).map((c) => c.id);
  const extra = Object.keys(translated).filter((id) => !ids.has(id));
  // Recipe titles are prose ("Weather widget"), not API names: they must be translated.
  const recipes = catalog.components.filter((c) => c.stories.some((st) => st.id.startsWith("recipe-")));
  if (!recipes.length) fail("no recipe component found: the Russian recipe-title check checks nothing");
  const untitled = recipes.filter((c) => !translated[c.id]?.[0]).map((c) => c.id);
  if (missing.length || extra.length || untitled.length)
    fail(
      `web/i18n.js componentsRu: missing ${missing.join(", ") || "none"}; not a component ${extra.join(", ") || "none"}; recipes without a Russian title ${untitled.join(", ") || "none"}`,
    );
}

// Pages.
await page.waitForSelector("#page h1");
if (!(await page.textContent("#page h1")).includes("Remote Compose Storybook")) fail("overview page did not render");
await page.screenshot({ path: path.join(outDir, "_overview.png") });
await page.goto(base + "#/coverage");
await page.waitForSelector(".cov-table");
// The page shows the coverage the build decided: the same counts, and for every covered block a
// story link (a block covered only through a control option links the stories offering it), or
// the helper functions that use it when no story page does.
{
  const cov = await page.evaluate(() => fetch("data/coverage.json").then((r) => r.json()));
  const shown = await page.evaluate(() => ({
    summary: document.querySelector("#page .meter").previousElementSibling.textContent,
    rows: [...document.querySelectorAll(".cov-table tr")].map((tr) => ({
      name: tr.cells[0].textContent,
      links: tr.cells[1].querySelectorAll("a, code").length,
    })),
  }));
  const { covered, total } = cov.summary;
  if (!shown.summary.includes(`${covered} of ${total}`))
    fail(`coverage page summary "${shown.summary}" is not ${covered}/${total}`);
  // The page lists the blocks in coverage.json's order (sorted by group, then name).
  if (shown.rows.length !== cov.blocks.length)
    fail(`coverage page lists ${shown.rows.length} of ${cov.blocks.length} blocks`);
  cov.blocks.forEach((b, i) => {
    const row = shown.rows[i] || { name: "", links: 0 };
    if (row.name !== b.name || (b.status === "covered") !== row.links > 0)
      fail(`coverage page row ${i}: ${row.name} with ${row.links} story links, coverage.json: ${b.name} ${b.status}`);
  });
}
await page.screenshot({ path: path.join(outDir, "_coverage.png"), fullPage: true });

// The stage layout for the next story; the control may be hidden (on a page without a stage).
async function setLayout(value) {
  await page.evaluate((v) => {
    const el = document.getElementById("layout");
    el.value = v;
    el.dispatchEvent(new Event("change"));
  }, value);
}

const { stageShot, stableStage, stageChangesFrom, localArgs, openStory, forgetRendered, waitRendered } = stageTools(
  page,
  base,
);

// The stage frame's shape and size as the page drew it.
async function stageFrame() {
  return page.evaluate(() => {
    const el = document.getElementById("stageFrame");
    return {
      round: el.classList.contains("round") && getComputedStyle(el).borderTopLeftRadius === "50%",
      width: el.offsetWidth,
      height: el.offsetHeight,
      background: getComputedStyle(el).backgroundColor,
    };
  });
}

async function setPlayerTheme(value) {
  await page.evaluate((v) => {
    const el = document.getElementById("playerTheme");
    el.value = v;
    el.dispatchEvent(new Event("change"));
  }, value);
}

// The settled stage a check measures; one that kept changing fails the check it is for.
async function settledStage(what) {
  const { png, settled } = await stableStage();
  if (!settled) fail(`${what}: the stage kept changing`);
  return png;
}

// Stage backgrounds as the spec gives them (web/app.js STAGE_BACKGROUNDS), written out on purpose:
// the expected values must not be read from the code under test.
const WEAR_STAGE = "rgb(0, 0, 0)";
const DARK_STAGE = "rgb(18, 19, 22)";

// The pixel the player itself draws near the stage's bottom-right corner (empty in the stories
// checked, centred or laid out from the top start), as CSS rgb(), polled until it is `want` or the
// deadline passes, and then the last one seen. The player's canvas is opaque (white where nothing
// is painted), so this is the player's colour, not the page frame's behind it.
async function stageCornerPixel(want, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const img = PNG.sync.read(await stageShot());
    const i = ((img.height - 5) * img.width + img.width - 5) * 4;
    const pixel = `rgb(${img.data[i]}, ${img.data[i + 1]}, ${img.data[i + 2]})`;
    if (pixel === want || Date.now() >= deadline) return pixel;
    await page.waitForTimeout(100);
  }
}

async function setViewport(value) {
  await page.evaluate((v) => {
    const el = document.getElementById("viewport");
    el.value = v;
    el.dispatchEvent(new Event("change"));
  }, value);
}

for (const s of stories) {
  if (only && !s.id.includes(only)) continue;
  const errorsBefore = pageErrors.length;
  const result = await openStory(s.id, localArgs(s));
  if (result !== "ok") {
    const overlay = await page.textContent("#stageOverlay").catch(() => "");
    fail(`${s.id}: ${result} ${overlay.trim().slice(0, 300)}`);
  }
  const shot = timeDriven(s.function) ? null : await stableStage();
  await page.locator("#stageWrap").screenshot({ path: path.join(outDir, s.id + ".png") });
  if (shot && !shot.settled)
    fail(`${s.id}: the stage kept changing, so it has no baseline to compare (an always-moving story: see timeDriven)`);
  else if (shot) {
    const stage = shot.png;
    const baseline = path.join(baselinesDir, s.id + ".png");
    if (updateBaselines) {
      fs.mkdirSync(baselinesDir, { recursive: true });
      fs.writeFileSync(baseline, stage);
    } else if (compareBaselines && fs.existsSync(baseline)) {
      compared++;
      const want = PNG.sync.read(fs.readFileSync(baseline));
      const got = PNG.sync.read(stage);
      if (want.width !== got.width || want.height !== got.height) {
        fail(`${s.id}: stage is ${got.width}×${got.height}, baseline ${want.width}×${want.height}`);
      } else {
        const diff = new PNG({ width: got.width, height: got.height });
        const changed = pixelmatch(want.data, got.data, diff.data, got.width, got.height, { threshold: 0.15 });
        const ratio = changed / (got.width * got.height);
        if (ratio > 0.005) {
          fs.writeFileSync(path.join(outDir, s.id + ".diff.png"), PNG.sync.write(diff));
          fs.writeFileSync(path.join(outDir, s.id + ".actual.png"), stage);
          fail(`${s.id}: ${(ratio * 100).toFixed(2)}% of the stage differs from its baseline (see ${s.id}.diff.png)`);
        }
      }
    }
  }
  // Every tab can be opened, and the tab bar stays visible whichever is open.
  if (s === stories.find((x) => !only || x.id.includes(only))) {
    for (const tab of ["code", "docs", "document", "changes", "host", "actions", "controls"]) {
      await page.click(`[data-tab="${tab}"]`);
      // The tab bar itself: its buttons keep their height even when the bar is squeezed to nothing.
      const bar = await page.evaluate(() => document.querySelector(".tabs").getBoundingClientRect().height);
      const shown = await page.evaluate((t) => !document.querySelector(`[data-body="${t}"]`).hidden, tab);
      if (bar < 30 || !shown) fail(`${s.id}: after opening "${tab}" the tab bar is ${bar.toFixed(0)}px high`);
    }
  }
  // Code tab: the story's source must be there.
  const code = await page.textContent("#code");
  if (!code.includes("fun " + s.function + "(")) fail(`${s.id}: Code tab lacks the source of ${s.function}`);
  // Docs tab: every symbol must resolve.
  const docs = await page.textContent("#docs");
  if (docs.includes("No signature found")) fail(`${s.id}: Docs tab has a symbol with no AndroidX signature`);
  // A Wear story opens on a round watch screen; every other story on a rectangle.
  const frame = await stageFrame();
  if (frame.round !== !!s.round || (s.round && frame.width !== frame.height))
    fail(`${s.id}: stage is ${frame.width}×${frame.height}, round ${frame.round}; the story says round ${!!s.round}`);
  if (pageErrors.length > errorsBefore)
    fail(`${s.id}: page errors: ${pageErrors.slice(errorsBefore).join(" | ").slice(0, 300)}`);
  console.log(`  ok ${s.id}`);
}

// A control change makes a new document and a diff.
if (!only) {
  await openStory("remote-row--weights");
  const before = await page.textContent("#docStats");
  await forgetRendered();
  await page.locator('[data-arg="firstWeight"]').fill("4");
  const changed = await waitRendered("remote-row--weights", 10000);
  if (changed !== "ok") fail(`changing firstWeight: ${changed}`);
  await page.click('[data-tab="changes"]');
  const diff = await page.textContent("#changes");
  // A hunk header and at least one changed line of the document.
  if (!/@@ -\d+,\d+ \+\d+,\d+ @@/.test(diff) || !/\n[+-](?![+-]{2})/.test(diff))
    fail("changing firstWeight produced no structural diff");
  const recorded = await page
    .waitForFunction(() => location.hash.includes("firstWeight=4"), null, { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  if (!recorded) fail("the URL did not record the changed arg: " + page.url());
  await page.screenshot({ path: path.join(outDir, "_changes.png") });
  console.log(`  ok control change (${before} → ${await page.textContent("#docStats")})`);

  // New args that draw the same document still reach the page as a document of those args, or a
  // test waiting for them would time out (remembered only swaps the call that builds the image;
  // swap changes only the bitmap's pixels, not the document's structure).
  for (const query of ["?remembered=true", "?remembered=false", "?remembered=false&swap=true"]) {
    const shown = await openStory("named-state--mutable-image", query);
    if (shown !== "ok") fail(`named-state--mutable-image${query}: ${shown}`);
  }
  // Opening the story the page already shows (no hash change) still waits for its document.
  if ((await openStory("named-state--mutable-image", "?remembered=false&swap=true")) !== "ok")
    fail("reopening the story the page shows did not render it");
  else console.log("  ok new args with the same document, and the same story again, render");

  // Taps below aim at fixed points of the story, so lay it out from the top start.
  await setLayout("topstart");
  // A tap on a host action reaches the Actions tab.
  await openStory("host-action--named");
  await settledStage("host-action--named");
  const box = await page.locator("#stageFrame").boundingBox();
  await page.mouse.click(box.x + 40, box.y + 25);
  const raised = await page
    .waitForFunction(() => Number(document.getElementById("actionsCount").textContent) > 0, null, { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (!raised) fail("tapping hostAction raised no event in the Actions tab");
  else console.log(`  ok host action (${await page.textContent("#actionsCount")} event)`);
  await page.click('[data-tab="actions"]');
  await page.screenshot({ path: path.join(outDir, "_actions.png") });

  // A story at rest sends no further documents (a recomposition loop would, many per second).
  await openStory("remote-row--arrangement");
  const storm = await page.evaluate(
    () =>
      new Promise((resolve) => {
        let count = 0;
        const on = () => count++;
        window.addEventListener("rcstorybook:document", on);
        setTimeout(() => {
          window.removeEventListener("rcstorybook:document", on);
          resolve(count);
        }, 2000);
      }),
  );
  if (storm > 0) fail(`a story at rest sent ${storm} documents in 2s`);
  else console.log("  ok a story at rest is quiet");

  // Accessibility: no serious or critical axe violation on the overview, a story or the coverage page.
  for (const hash of ["#/", "#/story/recipe-product-card--default", "#/coverage"]) {
    if (hash.startsWith("#/story/")) await openStory(hash.slice("#/story/".length));
    else {
      await page.goto(base + hash);
      await page.waitForSelector("#page h1");
    }
    const audit = await new AxeBuilder({ page }).analyze();
    const bad = audit.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    if (bad.length) fail(`${hash}: ${bad.map((v) => `${v.id} (${v.nodes.length})`).join(", ")}`);
    else console.log(`  ok accessibility ${hash}`);
  }

  // The round watch frame follows the story and the viewport: on for a Wear story, off for a
  // rectangular viewport or the next non-Wear story, on for a watch viewport whatever the story.
  {
    const wearStory = stories.find((x) => x.round);
    const shapes = [];
    await openStory(wearStory.id);
    shapes.push((await stageFrame()).round);
    for (const v of ["360x640", "watch192", "auto"]) {
      await setViewport(v);
      shapes.push((await stageFrame()).round);
      if (v === "360x640") {
        // Wear components draw in dark colors: the stage stays black on a rectangle too, in the
        // page frame and in the player (a pixel in the stage's empty corner).
        const pixel = await stageCornerPixel(WEAR_STAGE);
        const frameBg = (await stageFrame()).background;
        if (pixel !== WEAR_STAGE || frameBg !== WEAR_STAGE)
          fail(`${wearStory.id} on 360x640: stage pixel ${pixel}, frame ${frameBg} (want black)`);
      }
    }
    await openStory("remote-box--layering");
    shapes.push((await stageFrame()).round);
    await setViewport("watch227");
    shapes.push((await stageFrame()).round);
    // A non-Wear story on a watch viewport keeps its player theme's background (light here).
    const plainBg = (await stageFrame()).background;
    if (plainBg !== "rgb(255, 255, 255)") fail(`remote-box--layering on watch227: frame ${plainBg} (want white)`);
    await setViewport("auto");
    // The player paints the colour the page sends with the stage (web/app.js STAGE_BACKGROUNDS):
    // the dark theme's, behind the document as around it. Checked on the story's own rectangle, as
    // a round frame clips the corner.
    await setPlayerTheme("dark");
    const darkPixel = await stageCornerPixel(DARK_STAGE);
    const darkFrame = (await stageFrame()).background;
    if (darkPixel !== DARK_STAGE || darkFrame !== DARK_STAGE)
      fail(`remote-box--layering in the dark theme: stage pixel ${darkPixel}, frame ${darkFrame} (want #121316)`);
    await setPlayerTheme("light");
    const want = [true, false, true, true, false, true];
    if (shapes.join() !== want.join()) fail(`round frame across viewports and stories: ${shapes} (want ${want})`);
    else console.log("  ok round frame follows the story and the viewport");
  }

  // Returning to the same story from a page without a stage shows its document again.
  await setLayout("centered");
  await openStory("remote-box--layering");
  await page.goto(base + "#/");
  await page.waitForSelector("#page h1");
  if ((await openStory("remote-box--layering")) !== "ok") fail("returning to the same story left it rendering");
  else console.log("  ok return to the same story");

  // Late reports for the shown story's other args (the player still finishing the previous args)
  // change nothing on the page; reports for the args the page asked for are shown. Reports are
  // dispatched as the player dispatches them, and the listener runs inside dispatchEvent, so the
  // state read right after it is the state the report left: no waiting.
  {
    await openStory("remote-row--weights");
    // Args the page never asked for: a report of the story's previous args.
    const staleArgs = JSON.stringify({ firstWeight: "previous" });
    // Dispatches a report of `type` for the shown story with `fields`, for `args` (null: the args
    // the page asked for), and returns the stage's state right after.
    const inject = (type, fields, args) =>
      page.evaluate(
        ([eventType, reportFields, reportArgs]) => {
          const story = document.body.dataset.showing.split(" ")[0];
          const args = reportArgs ?? document.body.dataset.showing.slice(story.length + 1);
          const detail = JSON.stringify({ story, args, ...reportFields });
          window.dispatchEvent(new CustomEvent("rcstorybook:" + eventType, { detail }));
          const overlay = document.getElementById("stageOverlay");
          return {
            story,
            failed: document.body.dataset.failed ?? null,
            overlay: overlay.hidden ? null : overlay.textContent,
          };
        },
        [type, fields, args],
      );
    const panels = () =>
      page.evaluate(() => ({
        stats: document.getElementById("docStats").textContent,
        rendered: document.body.dataset.rendered,
        stageText: document.getElementById("stageText").textContent,
        document: document.getElementById("document").textContent,
      }));
    const injectedDocument = {
      bytes: 987654,
      operations: 4321,
      structure: "INJECTED DOCUMENT",
      diff: null,
      base64: "",
      texts: ["INJECTED TEXT"],
      named: [],
    };
    await page.click('[data-tab="document"]');
    const before = await panels();
    await inject("document", injectedDocument, staleArgs);
    const afterStale = await panels();
    const changed = Object.keys(before).filter((k) => before[k] !== afterStale[k]);
    if (changed.length) fail(`a document for the story's previous args changed ${changed.join(", ")}`);
    // The control: the same report with the args the page asked for reaches the panels.
    await inject("document", injectedDocument, null);
    const afterCurrent = await panels();
    if (!afterCurrent.stats.includes("4321") || !afterCurrent.document.includes("INJECTED DOCUMENT"))
      fail(`a document for the requested args was not shown: ${JSON.stringify(afterCurrent)}`);
    if (!changed.length && afterCurrent.stats.includes("4321"))
      console.log("  ok a late document for old args is dropped");
    await page.click('[data-tab="controls"]');

    // The same for a failure (ardmn/work#183). No story fails on purpose, so failures are
    // injected too; while the player "fails", its documents are kept from the page (the player
    // reports through window.dispatchEvent, wrapped here), so the page sees what it would see of a
    // real failure.
    const injectedFailure = { message: "INJECTED FAILURE" };
    const stale = await inject("failure", injectedFailure, staleArgs);
    if (stale.failed !== null || stale.overlay !== null)
      fail(`a failure of the story's previous args showed over the current ones: ${JSON.stringify(stale)}`);
    const shownArgs = () => page.evaluate(() => document.body.dataset.showing);
    const lastGood = await shownArgs();
    // The args shown now are the story's defaults (openStory above passed none).
    const weights = stories.find((st) => st.id === "remote-row--weights");
    const defaultWeight = String(weights.args.find((a) => a.name === "firstWeight").default);
    await page.evaluate(() => {
      window.e2eDispatch = window.dispatchEvent;
      window.dispatchEvent = (event) =>
        window.e2eHoldDocuments && event.type === "rcstorybook:document"
          ? true
          : window.e2eDispatch.call(window, event);
      window.e2eHoldDocuments = true;
    });
    // Waits until the page shows the failure (`failed`), or the stage with no failure, for the
    // args data-showing names when `showing` is given.
    const settled = (failed, showing) =>
      page
        .waitForFunction(
          ([wantFailed, wantShowing]) => {
            const { dataset } = document.body;
            const overlay = document.getElementById("stageOverlay");
            if (wantShowing && dataset.showing !== wantShowing) return false;
            return wantFailed
              ? dataset.failed === dataset.showing.split(" ")[0] &&
                  !overlay.hidden &&
                  overlay.textContent.includes("INJECTED FAILURE")
              : dataset.failed === undefined && overlay.hidden && dataset.rendered === dataset.showing;
          },
          [failed, showing],
          { timeout: 10000 },
        )
        .then(() => true)
        .catch(() => false);
    // New args fail: their failure shows.
    await page.locator('[data-arg="firstWeight"]').fill("3");
    await page.waitForFunction((was) => document.body.dataset.showing !== was, lastGood, { timeout: 10000 });
    const current = await inject("failure", injectedFailure, null);
    if (current.failed !== current.story || current.overlay === null)
      fail(`a failure of the requested args did not show: ${JSON.stringify(current)}`);
    // Back to the args of the last document: the player still draws it and reports nothing.
    await page.locator('[data-arg="firstWeight"]').fill(defaultWeight);
    const back = await settled(false, lastGood);
    if (!back) fail("returning to the last document's args left the failure of other args up");
    // The view re-rendered in the other language, and back, keeps the failure of the shown args.
    await page.locator('[data-arg="firstWeight"]').fill("3");
    await page.waitForFunction((was) => document.body.dataset.showing !== was, lastGood, { timeout: 10000 });
    await inject("failure", injectedFailure, null);
    // The language switch shows the story at the address's args, which follow a control change
    // a moment later (syncUrl): wait for them.
    await page.waitForFunction(() => location.hash.includes("firstWeight=3"), null, { timeout: 3000 });
    await page.click("#langBtn");
    const keptRu = await settled(true, null);
    await page.click("#langBtn");
    const keptEn = await settled(true, null);
    if (!keptRu || !keptEn)
      fail(`switching the language lost the failure of the shown args (ru ${keptRu}, en ${keptEn})`);
    // The player recovers: the next args' document takes the failure down.
    await page.evaluate(() => (window.e2eHoldDocuments = false));
    await page.locator('[data-arg="firstWeight"]').fill("2");
    const recovered = await settled(false, null);
    if (!recovered) fail("the next args' document left the failure of the previous ones up");
    // A render failure after the shown args' document: the language switch re-sends that document
    // (show() has nothing new), and the failure must stay up over it.
    await inject("failure", injectedFailure, null);
    await page.waitForFunction(() => location.hash.includes("firstWeight=2"), null, { timeout: 3000 });
    await page.click("#langBtn");
    const afterDocRu = await settled(true, null);
    await page.click("#langBtn");
    const afterDocEn = await settled(true, null);
    if (!afterDocRu || !afterDocEn)
      fail(`a document re-sent for the failed args took their failure down (ru ${afterDocRu}, en ${afterDocEn})`);
    await page.locator('[data-arg="firstWeight"]').fill(defaultWeight);
    const recoveredAgain = await settled(false, null);
    if (!recoveredAgain) fail("other args after a render failure left it up");
    await page.evaluate(() => (window.dispatchEvent = window.e2eDispatch));
    // A failure, then the overview, then the story at other args: the story view's "Rendering…"
    // stays up until their document, rather than the old failure taking it down. Read in the
    // hashchange listener after the page's own, which shows the story synchronously.
    await inject("failure", injectedFailure, null);
    const reopened = await page.evaluate(async () => {
      const id = document.body.dataset.showing.split(" ")[0];
      const shown = (hash) =>
        new Promise((resolve) => {
          addEventListener("hashchange", () => resolve(), { once: true });
          location.hash = hash;
        });
      await shown("#/");
      await shown("#/story/" + id + "?firstWeight=3");
      const overlay = document.getElementById("stageOverlay");
      return { failed: document.body.dataset.failed ?? null, overlay: overlay.hidden ? null : overlay.textContent };
    });
    const rendering = await page.evaluate(() => window.RcI18n.t("stage.rendering"));
    if (reopened.failed !== null || reopened.overlay !== rendering)
      fail(`reopening the story at other args after a failure: ${JSON.stringify(reopened)}`);
    if (!(await settled(false, null))) fail("reopening the story after a failure never rendered");
    if (
      stale.failed === null &&
      stale.overlay === null &&
      current.overlay &&
      [back, keptRu, keptEn, recovered, afterDocRu, afterDocEn, recoveredAgain].every(Boolean) &&
      reopened.overlay === rendering
    )
      console.log("  ok failures: late ones dropped, shown ones kept across a language switch, cleared by other args");
  }

  // Args from a URL are clamped or defaulted, and the Code tab prints what the player draws.
  await openStory("remote-box--content-alignment", "?boxSize=99999&childSize=abc&contentAlignment=Bogus");
  const usage = await page.textContent("#code pre");
  if (
    !usage.includes("boxSize = 320") ||
    !usage.includes("childSize = 72") ||
    !usage.includes("RemoteAlignment.Center")
  )
    fail("URL args were not normalised in the Code tab: " + usage.slice(0, 200));
  else console.log("  ok URL args normalised");

  // Nothing from the URL is ever markup: no element or event-handler attribute appears in the
  // controls, whatever the arg's type.
  const injected = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("#controls *")].some(
        (el) => el.tagName === "IMG" || [...el.attributes].some((at) => at.name.startsWith("on")),
      ),
    );
  await openStory("remote-box--empty", "?color=" + encodeURIComponent('FF"><img src=x onerror="alert(1)">'));
  const viaColor = await injected();
  await openStory("remote-text--basics", "?text=" + encodeURIComponent('x" onfocus="alert(1)" y="'));
  const viaText = await injected();
  if (viaColor || viaText) fail(`a URL arg injected markup (color: ${viaColor}, text: ${viaText})`);
  else console.log("  ok URL args are escaped");

  // Search finds a component and a story by their names in the other language too (the page is
  // English here): the Russian recipe title and the Russian story name.
  {
    const found = [];
    for (const [q, id] of [
      ["Виджет погоды", "recipe-weather-widget"],
      ["Варианты кнопки", "wear-button"],
    ]) {
      await page.fill("#search", q);
      found.push(await page.locator(`[data-comp="${id}"]`).count());
    }
    await page.fill("#search", "");
    if (found.some((n) => n !== 1)) fail(`search in the other language found ${found} (want 1,1)`);
    else console.log("  ok search matches names in either language");
  }
  await setLayout("topstart");

  // Host values replay the same document with values set by name.
  await setLayout("centered");
  await openStory("named-state--card");
  const statsBefore = await page.textContent("#docStats");
  const cardBefore = await settledStage("named-state--card");
  await page.click('[data-tab="host"]');
  await page.fill('[data-host="USER:title"]', "Live from the host");
  const cardChanged = await stageChangesFrom(cardBefore);
  const statsAfter = await page.textContent("#docStats");
  if (!cardChanged) fail("a host value changed nothing on the stage");
  else if (statsBefore !== statsAfter) fail(`a host value made a new document (${statsBefore} → ${statsAfter})`);
  else console.log("  ok host values replay the same document");
  await setLayout("topstart");

  // A tap on a valueChangeAction changes what is drawn.
  await openStory("clickable--counter");
  const shotA = await settledStage("clickable--counter");
  const c = await page.locator("#stageFrame").boundingBox();
  await page.mouse.click(c.x + 28, c.y + 28); // the "−" button at the row's start
  if (!(await stageChangesFrom(shotA))) fail("tapping the counter's − changed nothing on the stage");
  else console.log("  ok valueChangeAction redraws");

  await wearChecks({ page, openStory, settledStage, stageChangesFrom, forgetRendered, waitRendered, fail, outDir });
}

// Link previews, written by social.mjs: a page per story whose Open Graph tags name its own card,
// and which sends a browser on to the story with the link's args.
function jpegSize(buf) {
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xc2) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
const shareDir = path.join(site, "s");
if (only) {
  // A partial run checks stories only.
} else if (!fs.existsSync(shareDir)) {
  if (process.env.CI) fail("no link previews: run social.mjs before the test");
  else console.log("  link previews not generated (node social.mjs)");
} else {
  const meta = (html, prop) => {
    const m = new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)"`).exec(html);
    return m ? m[1].replace(/&amp;/g, "&") : null;
  };
  const cardOf = (html) => {
    const image = meta(html, "og:image");
    const m = image && /^https?:\/\/[^/]+\/(?:[^?]*?\/)?((?:s\/[\w-]+\/(?:ru\/)?card|social)\.jpg)\?v=/.exec(image);
    return m ? path.join(site, m[1]) : null;
  };
  const bad = [];
  for (const s of stories) {
    const file = path.join(shareDir, s.id, "index.html");
    if (!fs.existsSync(file)) {
      bad.push(`${s.id}: no page`);
      continue;
    }
    const html = fs.readFileSync(file, "utf8");
    const card = cardOf(html);
    const size = card && fs.existsSync(card) ? jpegSize(fs.readFileSync(card)) : null;
    if (!meta(html, "og:title")?.includes(s.component.title) || !meta(html, "og:description")) {
      bad.push(`${s.id}: title or description missing`);
    } else if (meta(html, "twitter:card") !== "summary_large_image") bad.push(`${s.id}: no large-image card`);
    else if (card !== path.join(shareDir, s.id, "card.jpg")) bad.push(`${s.id}: og:image ${meta(html, "og:image")}`);
    else if (!size || size.width !== 1200 || size.height !== 630) bad.push(`${s.id}: card ${JSON.stringify(size)}`);
    else if (/http-equiv="refresh"/.test(html)) bad.push(`${s.id}: a meta refresh would take crawlers to index.html`);
    // The Russian page has its own Russian card, not the English one.
    const ruFile = path.join(shareDir, s.id, "ru", "index.html");
    const ruHtml = fs.existsSync(ruFile) ? fs.readFileSync(ruFile, "utf8") : "";
    const ruCard = cardOf(ruHtml);
    const ruSize = ruCard && fs.existsSync(ruCard) ? jpegSize(fs.readFileSync(ruCard)) : null;
    if (ruCard !== path.join(shareDir, s.id, "ru", "card.jpg"))
      bad.push(`${s.id}/ru: og:image ${meta(ruHtml, "og:image")}`);
    else if (!ruSize || ruSize.width !== 1200 || ruSize.height !== 630)
      bad.push(`${s.id}/ru: card ${JSON.stringify(ruSize)}`);
    else if (!meta(ruHtml, "og:image:alt")?.startsWith(titleIn(s.component, "ru")))
      bad.push(`${s.id}/ru: og:image:alt ${meta(ruHtml, "og:image:alt")} does not name ${titleIn(s.component, "ru")}`);
  }
  const index = fs.readFileSync(path.join(site, "index.html"), "utf8");
  const siteCard = cardOf(index);
  if (!siteCard || !fs.existsSync(siteCard)) bad.push("index.html: no site card");
  if (bad.length) fail(`link previews: ${bad.slice(0, 5).join("; ")}${bad.length > 5 ? ` (+${bad.length - 5})` : ""}`);
  else console.log(`  ok ${stories.length} share pages with their own 1200x630 preview card`);

  // The share link opens the story with its args, and "Copy link" hands it out.
  const s = stories.find((x) => x.args.some((a) => a.type === "boolean"));
  const a = s.args.find((x) => x.type === "boolean");
  const value = a.default === "true" ? "false" : "true";
  await page.goto(`${base}s/${s.id}/?${a.name}=${value}`);
  const landed = (await waitRendered(s.id)) === "ok";
  const hash = await page.evaluate(() => location.hash);
  if (!landed || hash !== `#/story/${s.id}?${a.name}=${value}`) fail(`share page led to ${hash}`);
  else console.log("  ok a share link opens its story with the link's args");
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (t) => {
      window.copied = t;
    };
  });
  await page.click("#copyLink");
  const copied = await page
    .waitForFunction(() => window.copied, null, { timeout: 5000 })
    .then((h) => h.jsonValue())
    .catch(() => null);
  if (copied !== `${base}s/${s.id}/?${a.name}=${value}`) fail(`"Copy link" copied ${copied}`);
  else console.log('  ok "Copy link" hands out the share page');

  // Static pages for search engines: real content, structured data, both languages, no redirect.
  const siteUrl = new URL(meta(index, "og:url") || "https://example.invalid/");
  const absolute = (p) => new URL(p, siteUrl).href;
  const seo = [];
  for (const st of stories) {
    for (const lang of ["en", "ru"]) {
      const rel = `s/${st.id}/${lang === "ru" ? "ru/" : ""}`;
      const file = path.join(site, rel, "index.html");
      if (!fs.existsSync(file)) {
        seo.push(`${rel}: no page`);
        continue;
      }
      const html = fs.readFileSync(file, "utf8");
      const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
      const lds = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
      let ld = null;
      try {
        ld = JSON.parse(lds[0]?.[1] ?? "null");
      } catch {
        // reported below
      }
      if (!html.startsWith("<!doctype html>") || !html.includes(`<html lang="${lang}">`)) seo.push(`${rel}: lang`);
      else if (canonical !== absolute(rel)) seo.push(`${rel}: canonical ${canonical}`);
      else if (!/hreflang="ru"/.test(html) || !/hreflang="x-default"/.test(html)) seo.push(`${rel}: hreflang`);
      else if (!/<h1>/.test(html) || !html.includes(titleIn(st.component, lang)))
        seo.push(`${rel}: no h1 with the title`);
      else if (!/<pre><code>[\s\S]*@RemoteComposable/.test(html)) seo.push(`${rel}: no code`);
      else if (!Array.isArray(ld) || ld[0]["@type"] !== "TechArticle" || ld[1]["@type"] !== "BreadcrumbList")
        seo.push(`${rel}: structured data`);
      else if (!fs.existsSync(path.join(site, "s", st.id, "stage.png"))) seo.push(`${rel}: no stage image`);
    }
  }
  const sitemapXml = fs.readFileSync(path.join(site, "sitemap.xml"), "utf8");
  const locs = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  if (locs.length !== 1 + stories.length * 2) seo.push(`sitemap.xml: ${locs.length} URLs`);
  if (locs.some((l) => !l.startsWith(siteUrl.href))) seo.push("sitemap.xml: a URL outside the site");
  const llms = fs.readFileSync(path.join(site, "llms.txt"), "utf8");
  if (!llms.startsWith("# ") || stories.some((st) => !llms.includes(absolute(`s/${st.id}/`)))) {
    seo.push("llms.txt: a story is missing");
  }
  if (!index.includes(`href="s/${stories[0].id}/"`) || !/application\/ld\+json/.test(index)) {
    seo.push("index.html: no static catalog or structured data");
  }
  if (seo.length) fail(`static pages: ${seo.slice(0, 5).join("; ")}${seo.length > 5 ? ` (+${seo.length - 5})` : ""}`);
  else console.log(`  ok ${stories.length * 2} static pages (English, Russian), sitemap.xml and llms.txt`);

  // Without a query the page stays (search engines that run JavaScript index it); "play" opens the
  // story, and the Russian page opens it in Russian.
  await page.goto(`${base}s/${s.id}/`);
  await page.waitForTimeout(500);
  if (!page.url().endsWith(`/s/${s.id}/`)) fail(`the static page went on to ${page.url()}`);
  else console.log("  ok the static page stays a page");
  const audit = await new AxeBuilder({ page }).analyze();
  const badA11y = audit.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  if (badA11y.length) fail(`s/${s.id}/: ${badA11y.map((v) => `${v.id} (${v.nodes.length})`).join(", ")}`);
  else console.log("  ok accessibility of a static page");
  await page.goto(`${base}s/${s.id}/ru/?play`);
  await page.waitForURL(/#\/story\//, { timeout: 10000 }).catch(() => {});
  const ru = await page.evaluate(() => [location.search, location.hash, document.documentElement.lang]);
  if (ru[0] !== "?lang=ru" || ru[1] !== `#/story/${s.id}` || ru[2] !== "ru") fail(`?play led to ${ru.join(" ")}`);
  else console.log("  ok ?play opens the story, in the page's language");
  await page.evaluate(() => localStorage.removeItem("rcsb-lang"));
}

// The Russian page names everything a screen reader reads in Russian (ardmn/work#182): no label,
// title or placeholder in the page (the player's canvas included) is an English text the
// dictionary translates, and the Controls tab describes args in Russian. Switching the language
// relabels the canvas. Its own context: the page remembers the language it was opened in.
// (The arg-doc check above fails the run when no story documents an arg.)
const documented = stories.find((st) => st.args.some((a) => a.doc));
if (!only && documented) {
  const ruContext = await browser.newContext({ viewport: { width: 1360, height: 1000 }, locale: "ru-RU" });
  const ruPage = await ruContext.newPage();
  await ruPage.goto(base + "?lang=ru");
  await ruPage.waitForFunction(() => !!window.rcStorybook, null, { timeout: 60000 });
  const shown = await stageTools(ruPage, base + "?lang=ru").openStory(documented.id);
  if (shown !== "ok") fail(`?lang=ru ${documented.id}: ${shown}`);
  const { english, docs, wanted } = await ruPage.evaluate(() => {
    const { en, ru, argDocsRu } = window.RcI18n.keys;
    // The English texts the dictionary translates, as patterns: "{name} colour" matches any name.
    const literal = (text) => text.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    const translated = Object.keys(en)
      .filter((k) => ru[k] !== en[k])
      .map((k) => new RegExp("^" + literal(en[k]).replace(/\{\w+\}/g, ".+") + "$", "s"));
    const isEnglish = (value) => value !== null && translated.some((re) => re.test(value));
    const all = [];
    const walk = (root) =>
      root.querySelectorAll("*").forEach((el) => {
        all.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      });
    walk(document);
    const english = all.flatMap((el) =>
      ["aria-label", "title", "placeholder"]
        .filter((at) => isEnglish(el.getAttribute(at)))
        .map((at) => `${el.id || el.tagName.toLowerCase()} ${at}="${el.getAttribute(at)}"`),
    );
    const docs = [...document.querySelectorAll("#controls td.doc")].map((td) => td.textContent).filter(Boolean);
    return { english, docs, wanted: Object.values(argDocsRu) };
  });
  if (english.length) fail(`?lang=ru: English left: ${english.join("; ")}`);
  if (!docs.length || docs.some((d) => !wanted.includes(d)))
    fail(`?lang=ru ${documented.id}: arg descriptions ${JSON.stringify(docs)}`);
  await ruPage.click("#langBtn");
  const canvasLabel = await ruPage.evaluate(() => {
    for (const el of document.querySelectorAll("#stage, #stage *")) {
      const canvas = (el.shadowRoot || el).querySelector("canvas");
      if (canvas) return canvas.getAttribute("aria-label");
    }
    return null;
  });
  const wantCanvas = await ruPage.evaluate(() => window.RcI18n.keys.en["stage.canvas"]);
  if (canvasLabel !== wantCanvas) fail(`after switching to English the canvas is labelled ${canvasLabel}`);
  if (!english.length && docs.length && canvasLabel === wantCanvas)
    console.log(`  ok Russian labels and arg descriptions (${documented.id}), the canvas relabelled in English`);
  await ruContext.close();
}

await browser.close();
closeServer();
console.log(
  compareBaselines
    ? `\n${compared} stories compared with their visual baselines`
    : "\nvisual baselines not compared (pass --compare-baselines, or run in CI)",
);
console.log(failures.length ? `\n${failures.length} failure(s)` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
