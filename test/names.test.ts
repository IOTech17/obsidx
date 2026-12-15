import { expect, it } from "vitest";

import { joinNameExt, splitNameExt } from "../src/internxt/names";

it("splits names like Go buckets.SplitNameExt", () => {
	expect(splitNameExt("a.tar.gz")).toEqual(["a.tar", "gz"]);
	expect(splitNameExt(".bashrc")).toEqual([".bashrc", ""]);
	expect(splitNameExt("README")).toEqual(["README", ""]);
	expect(splitNameExt("a.")).toEqual(["a", ""]);
	expect(joinNameExt("a.tar", "gz")).toBe("a.tar.gz");
	expect(joinNameExt("README", "")).toBe("README");
});
