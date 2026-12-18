import { expect, test, type Page } from "@playwright/test";

async function mockMicrophone(page: Page) {
  await page.addInitScript(() => {
    class FakeAudioContext {
      constructor() {
        (window as unknown as { __fakeVoiceContext: FakeAudioContext }).__fakeVoiceContext = this;
      }
      sampleRate = 16_000;
      state: AudioContextState = "running";
      destination = {} as AudioDestinationNode;
      processor: ScriptProcessorNode | null = null;

      async resume() {}
      async close() { this.state = "closed"; }
      createMediaStreamSource(_stream: MediaStream) {
        return { connect() {}, disconnect() {} } as unknown as MediaStreamAudioSourceNode;
      }
      createScriptProcessor() {
        const processor = {
          onaudioprocess: null as ScriptProcessorNode["onaudioprocess"],
          connect() {},
          disconnect() {},
        } as unknown as ScriptProcessorNode;
        this.processor = processor;
        return processor;
      }
      feed() {
        if (!this.processor?.onaudioprocess) return;
        const samples = new Float32Array(4096).fill(0.02);
        const output = new Float32Array(4096);
        this.processor.onaudioprocess({
          inputBuffer: { getChannelData: () => samples },
          outputBuffer: { getChannelData: () => output },
        } as unknown as AudioProcessingEvent);
      }
    }

    Object.defineProperty(window, "AudioContext", { configurable: true, value: FakeAudioContext });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
    });
    let voiceTick: (() => void) | undefined;
    const nativeSetInterval = window.setInterval.bind(window);
    window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 5000 && typeof handler === "function") voiceTick = handler as () => void;
      return nativeSetInterval(handler, timeout, ...args);
    }) as typeof window.setInterval;
    Object.defineProperty(window, "__feedVoiceAudio", {
      value: () => (window as unknown as { __fakeVoiceContext?: FakeAudioContext }).__fakeVoiceContext?.feed(),
    });
    Object.defineProperty(window, "__transcribeVoiceChunk", {
      value: () => voiceTick?.(),
    });
  });
}

test("voice transcription appears in the goal textbox while recording", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockMicrophone(page);
  await page.route("**/api/audio/transcribe", async (route) => {
    const payload = route.request().postData() || "";
    expect(payload).toContain('filename="voice.wav"');
    expect(payload).toContain("Content-Type: audio/wav");
    expect(payload).toContain("RIFF");
    expect(payload).toContain("WAVE");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "summarize the open page", provider: "faster-whisper" }),
    });
  });

  await page.goto("/");
  const goal = page.getByLabel("Agent goal");
  await goal.fill("Please");
  await page.getByRole("button", { name: "Voice input" }).click();
  await expect(goal).toHaveAttribute("placeholder", /transcript will appear here/i);
  await page.evaluate(() => {
    (window as unknown as { __feedVoiceAudio: () => void }).__feedVoiceAudio();
    (window as unknown as { __feedVoiceAudio: () => void }).__feedVoiceAudio();
    (window as unknown as { __feedVoiceAudio: () => void }).__feedVoiceAudio();
    (window as unknown as { __feedVoiceAudio: () => void }).__feedVoiceAudio();
    (window as unknown as { __transcribeVoiceChunk: () => void }).__transcribeVoiceChunk();
  });

  await expect(goal).toHaveValue("Please summarize the open page");
  await expect(page.getByRole("status").filter({ hasText: "live transcript from local Whisper" })).toBeVisible();
  await page.getByRole("button", { name: "Stop voice input" }).click();
  await expect(goal).toHaveValue("Please summarize the open page");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("voice transcription errors are visible instead of silently ignored", async ({ page }) => {
  await mockMicrophone(page);
  await page.route("**/api/audio/transcribe", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ detail: "Local Whisper could not transcribe this recording." }),
  }));

  await page.goto("/");
  await page.getByRole("button", { name: "Voice input" }).click();
  await page.evaluate(() => {
    for (let index = 0; index < 4; index += 1) (window as unknown as { __feedVoiceAudio: () => void }).__feedVoiceAudio();
    (window as unknown as { __transcribeVoiceChunk: () => void }).__transcribeVoiceChunk();
  });
  await expect(page.getByRole("status").filter({ hasText: "Local Whisper could not transcribe" })).toBeVisible();
  await page.getByRole("button", { name: "Stop voice input" }).click();
});
