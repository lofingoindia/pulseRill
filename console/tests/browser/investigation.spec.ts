// The way from an alert to its cause: links that keep the service and the
// time, charts that show when errors started, and zooming into that moment.
import { randomUUID } from "node:crypto";
import { test, expect, signIn, register } from "./fixtures.js";

const minute = 60000,
  scope = "app=restaurant&environment=production";
type Monitor = Parameters<typeof register>[0];

/** An API with a request count for each of the last minutes, and its errors. */
function recordMinutes(
  monitor: Monitor,
  service: string,
  minutes: { requests: number; errors?: number }[],
  metricNames = ["http.requests", "http.errors", "http.duration"],
) {
  const key = register(monitor, {
      service,
      type: "api",
      metricNames: metricNames as never,
      labels: { route: ["/orders", "/other"] },
    }),
    credential = monitor.store.authenticate(`Bearer ${key.token}`),
    first = Math.floor(Date.now() / minute) * minute - minutes.length * minute,
    boot = randomUUID(),
    labels = { route: "/orders" };
  minutes.forEach(({ requests, errors }, index) => {
    const start = first + index * minute;
    if (requests)
      monitor.store.ingestMetrics(
        {
          version: 1,
          app: "restaurant",
          environment: "production",
          service,
          instance: "one",
          boot,
          sequence: index + 1,
          start,
          end: start + 1000,
          metrics: [
            { name: "http.requests", labels, value: requests },
            ...(errors
              ? [{ name: "http.errors" as const, labels, value: errors }]
              : []),
            ...(metricNames.includes("http.duration")
              ? [
                  {
                    name: "http.duration" as const,
                    labels,
                    count: requests,
                    sum: requests * 20,
                    buckets: [0, 0, requests, ...Array<number>(10).fill(0)],
                  },
                ]
              : []),
          ],
        },
        credential,
        start + 1000,
      );
  });
  return { ...key, first };
}

test("investigation: a chart draws the value between two times without data", async ({
  page,
  monitor,
}) => {
  recordMinutes(monitor, "api", [
    { requests: 20 },
    { requests: 0 },
    { requests: 20 },
    { requests: 0 },
    { requests: 20 },
  ]);
  await signIn(page);
  await page.goto(`/performance?${scope}&metric=http.requests`);
  const chart = page.locator(".metric-chart").first();
  await expect(chart).toHaveAttribute("aria-label", /\. 3 points/);
  // No line leads to a minute between two gaps, so it has a point.
  const drawn = () =>
    chart.locator("canvas").evaluate((node) => {
      const canvas = node as HTMLCanvasElement,
        { data } = canvas
          .getContext("2d")!
          .getImageData(0, 0, canvas.width, canvas.height),
        probe = document.createElement("canvas").getContext("2d")!;
      probe.fillStyle = getComputedStyle(node)
        .getPropertyValue("--pr-chart-1")
        .trim();
      probe.fillRect(0, 0, 1, 1);
      const colour = probe.getImageData(0, 0, 1, 1).data;
      let pixels = 0;
      for (let i = 0; i < data.length; i += 4)
        if ([0, 1, 2, 3].every((part) => data[i + part] === colour[part]))
          pixels++;
      return pixels;
    });
  await expect.poll(drawn).toBeGreaterThan(20);
});
