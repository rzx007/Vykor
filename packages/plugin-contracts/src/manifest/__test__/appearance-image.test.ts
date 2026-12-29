import { expect, it } from "vitest";
import { inspectAppearanceImage } from "../appearance-image.js";

it.each([
  ["image/jpeg", "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCCAp4p/9k="],
  ["image/webp", "UklGRjoAAABXRUJQVlA4IC4AAACQAQCdASoCAAMAAUAmJaACdLoAA5gA/u7T3/76Af96Af96Af2mf4tpHQpPAAAA"],
])("accepts a normal static %s", (mime, base64) => {
  expect(inspectAppearanceImage(Buffer.from(base64, "base64"))).toEqual({ mime, width: 2, height: 3, frames: 1 });
});

it("bounds a GIF preview by its frame count before decoding", () => {
  const tinyGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const frameStart = tinyGif.indexOf(0x2c, 13);
  const frame = tinyGif.subarray(frameStart, -1);
  const gifWithFrames = (count: number) => Buffer.concat([
    tinyGif.subarray(0, frameStart), ...Array<Buffer>(count).fill(frame), tinyGif.subarray(-1),
  ]);
  expect(inspectAppearanceImage(gifWithFrames(64))).toEqual({ mime: "image/gif", width: 1, height: 1, frames: 64 });
  expect(inspectAppearanceImage(gifWithFrames(65))).toBeNull();
});
