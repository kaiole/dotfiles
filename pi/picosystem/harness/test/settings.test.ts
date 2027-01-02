import assert from "node:assert/strict";
import { test } from "node:test";
import { change, codexFooter, completions, cycleEffort, summary } from "../settings.ts";
import type { Capability } from "../catalog.ts";

const catalog: Capability[] = [
  { model: "small", efforts: ["low"], speeds: ["standard"] },
  { model: "large", efforts: ["high", "future-effort"], speeds: ["standard", "fast", "ultrafast", "flex"] },
];

function setup(choose: string[] = [], answers: boolean[] = []) {
  let probes = 0;
  const prompts: string[] = [], menus: string[][] = [];
  const control: Parameters<typeof change>[2] = {
    ui: {
      async select(_: string, options: string[]) {
        menus.push(options);
        const label = choose.shift();
        if (label === undefined) return;
        const result = options.find(option => option.startsWith(label));
        assert.ok(result, `${label} not in ${JSON.stringify(options)}`);
        return result;
      },
    } as any,
    signal: new AbortController().signal, cwd: "/project",
    confirm: async (_, title, details) => {
      prompts.push(`${title}\n${details}`);
      return answers.shift() ?? false;
    },
    async probe() { probes++; return catalog; },
    verify() {},
  };
  return { prompts, menus, control, get probes() { return probes; } };
}

test("argument suggestions never launch anything and use only the in-memory catalog", () => {
  assert.equal(completions("", false, catalog, true), null);
  assert.equal(completions("fast", false, catalog), null);
  assert.equal(completions("model lar", false, catalog), null);
  assert.deepEqual(completions("fast o", true, [])?.map(i => i.value), ["fast on", "fast off"]);
  assert.deepEqual(completions("", true, [], true)?.map(i => i.value), ["on", "off", "default"]);
  assert.deepEqual(completions("effort ", true, [])?.map(i => i.value), ["effort default"]);
  assert.equal(completions("effort fut", true, catalog)?.[0].value, "effort future-effort");
  assert.equal(completions("model la", true, catalog)?.[0].value, "model large");
});

test("complete arguments leave Enter free to submit instead of accepting an identical suggestion", () => {
  for (const value of ["on", "off", "default"]) {
    assert.equal(completions(value, true, catalog, true), null);
    assert.equal(completions(`fast ${value}`, true, catalog), null);
  }
  const models = [...catalog, { ...catalog[1], model: "large-v2" }];
  for (const args of ["settings", "status", "reset", "fast", "effort high", "effort default", "model large", "model default"]) {
    assert.equal(completions(args, true, models), null, args);
  }
  assert.equal(completions("model large-", true, models)?.[0].value, "model large-v2");
});

test("cycling follows the displayed effort and native model order without clearing speed or a sticky resume", () => {
  const current = { resume: "thread", loadedModel: "large", stickyEffort: true, codex: { speed: "fast" as const } };
  assert.deepEqual(cycleEffort(current, { model: "large", effort: "high" }, catalog), {
    model: undefined, options: { speed: "fast", effort: "future-effort" }, reset: false,
  });
  const chosen = { ...current, codex: { ...current.codex, effort: "future-effort" } };
  assert.equal(cycleEffort(chosen, { effort: "high" }, catalog).options.effort, "high");
  assert.equal(cycleEffort(chosen, undefined, catalog).options.effort, "high");
  const observed = { model: "large", effort: "high", efforts: ["high", "persistent"] };
  assert.equal(cycleEffort(current, observed, []).options.effort, "persistent");
  assert.equal(cycleEffort(current, observed, catalog).options.effort, "persistent");
  assert.deepEqual(cycleEffort({ model: "large" }, undefined, catalog), {
    model: "large", options: { effort: "high" }, reset: false,
  });
});

test("only an unknown default spans models; don't guess levels or write a redundant choice", () => {
  assert.equal(cycleEffort({}, undefined, catalog).options.effort, "low");
  assert.equal(cycleEffort({ codex: { effort: "low" } }, undefined, catalog).options.effort, "high");
  assert.throws(() => cycleEffort({ model: "missing" }, undefined, catalog), /No Codex efforts/);
  assert.throws(() => cycleEffort({}, { model: "large", efforts: [] }, catalog), /No Codex efforts/);
  assert.throws(() => cycleEffort({}, { model: "small", effort: "low" }, catalog), /only one/);
});

test("/fast is local and optional; premium activation on the CLI default requires its own deliberate consent", async () => {
  const no = setup(["Fast"]);
  assert.equal(await change({}, "fast", no.control), undefined);
  assert.equal(no.probes, 0);
  assert.match(no.prompts[0], /Default[\s\S]*cost[\s\S]*quota/);
  assert.doesNotMatch(no.menus[0].join("\n"), /Ultra/);
  const h = setup([], [true]);
  const current = { codex: { effort: "future" }, resume: "thread" };
  assert.deepEqual(await change(current, "fast on", h.control), {
    model: undefined, options: { speed: "fast", effort: "future" }, reset: false,
  });
  assert.equal(h.probes, 0);
  assert.equal(h.prompts.length, 1);
  for (const input of ["fast yes", "fast on now", "effort !shell", "effort", "settings query", "model x y"]) {
    await assert.rejects(change({}, input, h.control), /\/fast/);
  }
});

test("Apply commits all staged fields together; selecting another model drops unrelated overrides and narrows choices", async () => {
  const current = { model: "small", codex: { speed: "fast" as const, effort: "low" }, resume: "history" };
  const choose = ["Model", "large", "Effort", "future-effort", "Speed", "Ultrafast", "Apply"];
  const h = setup(choose, [true, true]);
  assert.deepEqual(await change(current, "settings", h.control), {
    model: "large", options: { effort: "future-effort", speed: "ultrafast" }, reset: true,
  });
  assert.equal(h.probes, 1);
  assert.match(h.prompts[0], /account/);
  assert.match(h.prompts[1], /Ultrafast/);
  assert.deepEqual(h.menus[2].slice(1, 3), ["Effort  Default (inherit)", "Speed   Inherit"]);
  assert.ok(h.menus[2].includes("Apply · start fresh"));
  assert.ok(!h.menus[3].includes("low"));
  assert.match(h.menus[5].join("\n"), /Flex/);
  assert.deepEqual(current.codex, { speed: "fast", effort: "low" });
  const small = setup(["Speed"], [true]);
  assert.equal(await change({ model: "small" }, "settings", small.control), undefined);
  assert.doesNotMatch(small.menus.at(-1)!.join("\n"), /Fast ·|Ultrafast|Flex/);
});

test("catalog consent does not enable a tier or force a model; cancel and unchanged Apply are no-ops", async () => {
  const no = setup();
  assert.equal(await change({}, "settings", no.control), undefined);
  assert.equal(no.probes, 0);
  for (const steps of [["Speed", "Fast", "Cancel"], ["Effort", "high"], ["Apply"], ["Speed", "Fast", "Apply"]]) {
    const h = setup(steps, [true]);
    assert.equal(await change({}, "settings", h.control), undefined);
    assert.equal(h.probes, 1);
  }
  const cli = setup(["Speed", "Fast", "Apply"], [true, true]);
  assert.deepEqual(await change({}, "settings", cli.control), { model: undefined, options: { speed: "fast" }, reset: false });
});

test("speed and explicit effort changes avoid reset; reset retains settings; switching model never carries paid options", async () => {
  const h = setup();
  const current = { model: "large", codex: { speed: "fast" as const, effort: "high" }, resume: "history" };
  const edit = (args: string) => change(current, args, h.control);
  assert.deepEqual(await edit("fast default"), { model: "large", options: { effort: "high" }, reset: false });
  assert.deepEqual(await edit("fast off"), { model: "large", options: { speed: "standard", effort: "high" }, reset: false });
  assert.deepEqual(await edit("effort future"), { model: "large", options: { speed: "fast", effort: "future" }, reset: false });
  assert.deepEqual(await edit("effort default"), { model: "large", options: { speed: "fast" }, reset: false });
  assert.deepEqual(await change({ ...current, stickyEffort: true }, "effort default", h.control),
    { model: "large", options: { speed: "fast" }, reset: false });
  assert.deepEqual(await change({ ...current, model: undefined, stickyEffort: true }, "effort default", h.control),
    { model: undefined, options: { speed: "fast" }, reset: true });
  assert.deepEqual(await edit("reset"), { model: "large", options: current.codex, reset: true });
  assert.deepEqual(await edit("model small"), { model: "small", options: {}, reset: true });
  assert.deepEqual(await edit("model default"), { model: undefined, options: {}, reset: true });
  assert.equal(h.probes, 0);
  assert.deepEqual(h.prompts, []);
});

test("the model slot shows only the selected or observed model, reasoning and speed", () => {
  const model = "gpt-6.3-astra", effort = "persistent";
  const registry = { find(provider: string, id: string) {
    assert.equal(provider, "openai-codex");
    if (id === model) return { name: "GPT-6.3 Astra" };
  } } as Parameters<typeof codexFooter>[2];
  const info = { model, effort, serviceTier: "priority", last: 2100, window: 100000 };
  const fast = "󱐋 GPT-6.3 Astra (CDX) · persistent";
  assert.equal(codexFooter({}, undefined, registry).identity, "Default (CDX)");
  assert.equal(codexFooter({ model, codex: { speed: "fast", effort } }, undefined, registry).identity, fast);
  assert.equal(codexFooter({ resume: "thread" }, info, registry).identity, fast);
  assert.equal(codexFooter({}, { ...info, serviceTier: "fast" }, registry).identity, fast);
  assert.equal(codexFooter({ loadedModel: model, codex: { effort } }, undefined, registry).identity, fast.slice("󱐋 ".length));
  assert.equal(codexFooter({ codex: { speed: "standard", effort: "high" } }, info, registry).identity, "GPT-6.3 Astra (CDX) · high");
  assert.equal(codexFooter({ model: "my-model", codex: { speed: "flex" } }, undefined, registry).identity, "Flex my-model (CDX)");
  assert.equal(codexFooter({ codex: { speed: "ultrafast" } }, info, registry).identity, "󱐋" + fast);
  assert.equal(codexFooter({}, { serviceTier: "unrecognized" }, registry).identity, "Default (CDX)");
});

test("status distinguishes the request, prior base tier and last model call from any total", () => {
  const info = { model: "native", effort: "high", serviceTier: "priority", last: 9000, window: 128000 };
  const current = { codex: { speed: "standard" as const }, resume: "id" };
  assert.match(summary(current, info), /Standard requested[\s\S]*base tier: priority[\s\S]*Last reported call: 9000[\s\S]*window: 128000/);
  assert.match(summary({}), /fresh[\s\S]*inherit speed/);
});
