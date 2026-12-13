import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { Agent, fetch } from "undici";

export async function publicAddress(host: string): Promise<string> {
  const answers = await lookup(host, { all: true });
  if (!answers.length || answers.some(({ address }) => ipaddr.process(address).range() !== "unicast")) {
    throw new Error("Portal resolved to a non-public address");
  }
  return answers.find(({ family }) => family === 4)?.address ?? answers[0].address;
}

export function trustedUrl(input: string, hosts: readonly string[]): URL {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.port || url.username || url.password || !hosts.includes(url.hostname)) {
    throw new Error("Unsupported HTTPS URL");
  }
  return url;
}

export async function fetchImage(input: string, hosts: readonly string[]): Promise<Buffer | undefined> {
  const limit = 5 * 1024 * 1024;
  for (let hop = 0; hop <= 2; hop++) {
    const url = trustedUrl(input, hosts);
    const address = await publicAddress(url.hostname);
    const family = address.includes(":") ? 6 : 4;
    const agent = new Agent({
      connect: {
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      },
    });
    try {
      const response = await fetch(url, {
        dispatcher: agent,
        redirect: "manual",
        signal: AbortSignal.timeout(7000),
      });
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get("location");
        await response.body?.cancel();
        if (!next) return;
        input = new URL(next, url).href;
        continue;
      }
      if (!response.ok || !response.body ||
          !/^image\/(?:jpeg|png|webp|avif)(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
          Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) return;
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks, size);
    } finally {
      await agent.destroy();
    }
  }
}
