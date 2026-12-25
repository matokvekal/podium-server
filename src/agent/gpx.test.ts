import { describe, expect, it } from "vitest";
import { GPX_MAX_BYTES, GPX_MAX_POINTS } from "./agent.config.js";
import { parseUploadedGpx } from "./gpx.js";

const gpx = (inner: string) =>
  Buffer.from(`<?xml version="1.0"?><gpx version="1.1">${inner}</gpx>`);
const trk = (points: string) => gpx(`<trk><trkseg>${points}</trkseg></trk>`);
const two = '<trkpt lat="31.8" lon="34.9"><ele>100</ele></trkpt><trkpt lat="31.81" lon="34.9"/>';

describe("parseUploadedGpx", () => {
  it("reads points and elevation, including self-closing points", () => {
    expect(parseUploadedGpx(trk(two)).points).toEqual([
      { lat: 31.8, lng: 34.9, ele: 100 },
      { lat: 31.81, lng: 34.9, ele: null },
    ]);
  });
  it("falls back to route points, and ignores waypoints", () => {
    const body = gpx(
      '<wpt lat="1" lon="1"><ele>5</ele></wpt><rte><rtept lat="31.8" lon="34.9"/><rtept lat="31.9" lon="34.9"/></rte>',
    );
    expect(parseUploadedGpx(body).points).toHaveLength(2);
  });
  it("is not fooled by points inside comments or CDATA", () => {
    const body = trk(
      `<!-- <trkpt lat="0" lon="0"/> --><name><![CDATA[<trkpt lat="1" lon="1"/>]]></name>${two}`,
    );
    expect(parseUploadedGpx(body).points).toHaveLength(2);
  });
  it("skips and counts out-of-range coordinates", () => {
    const result = parseUploadedGpx(trk(`${two}<trkpt lat="99" lon="34.9"/>`));
    expect(result.points).toHaveLength(2);
    expect(result.skippedPoints).toBe(1);
  });

  it.each([
    ["empty", Buffer.alloc(0)],
    ["not GPX", Buffer.from("<html></html>")],
    ["plain text", Buffer.from("hello")],
    ["binary", Buffer.from([0xff, 0xfe, 0x00, 0x81])],
    ["truncated", Buffer.from('<gpx><trk><trkseg><trkpt lat="1" lon="1">')],
    ["one point", trk('<trkpt lat="31.8" lon="34.9"/>')],
    ["entity declaration", Buffer.from('<!DOCTYPE gpx [<!ENTITY a "b">]><gpx></gpx>')],
    ["unterminated comment", Buffer.from("<gpx><!-- ")],
  ])("rejects %s", (_name, body) => {
    expect(() => parseUploadedGpx(body)).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it("rejects too many points and too large a file", () => {
    const many = '<trkpt lat="31.8" lon="34.9"/>'.repeat(GPX_MAX_POINTS + 1);
    expect(() => parseUploadedGpx(trk(many))).toThrowError(/more than/);
    expect(() => parseUploadedGpx(Buffer.alloc(GPX_MAX_BYTES + 1, "a"))).toThrowError(
      expect.objectContaining({ status: 413 }),
    );
  });

  it.each(["<trk>", "<trkpt ", '<trkpt lat="1" lon="1">', "<!--", "<", "<ele>"])(
    "handles a hostile file of repeated %s in linear time",
    (piece) => {
      const body = Buffer.from(`<gpx>${piece.repeat(Math.floor(5_000_000 / piece.length))}`);
      const started = Date.now();
      expect(() => parseUploadedGpx(body)).toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
    },
  );
});
