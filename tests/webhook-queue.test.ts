import { expect, test } from "bun:test";
import { WebhookQueue } from "@/services/webhookQueue";

test("one receiver cannot monopolize HTTP slots or admit unbounded deliveries", async () => {
  const queue = new WebhookQueue(2, 4, 2);
  const a = "http://receiver-a.test";
  const b = "http://receiver-b.test";
  const hold = Promise.withResolvers<void>();
  const first = queue.deliver(a, () => queue.request(a, () => hold.promise));
  const second = queue.deliver(a, () => queue.request(a, async () => "A"));
  expect(await queue.deliver(a, async () => "overflow")).toBeUndefined();
  expect(await queue.deliver(b, () => queue.request(b, async () => "B"))).toBe("B");
  hold.resolve();
  await first;
  expect(await second).toBe("A");
  expect(await queue.deliver(a, async () => "recovered")).toBe("recovered");
});

test("a delivery between retry attempts does not hold an HTTP slot", async () => {
  const queue = new WebhookQueue(1, 4, 2);
  const a = "http://receiver-a.test";
  const b = "http://receiver-b.test";
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const slow = queue.deliver(a, async () => {
    await queue.request(a, async () => "retryable");
    waiting.resolve();
    await resume.promise;
    return queue.request(a, async () => "finished");
  });
  await waiting.promise;
  expect(await queue.deliver(b, () => queue.request(b, async () => "fast"))).toBe("fast");
  resume.resolve();
  expect(await slow).toBe("finished");
});
