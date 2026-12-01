export declare function validatePackageVersion(version: unknown): void;
export declare function releaseVersion(tag: string): string;
export declare function renderReleaseNotes(
	root: string,
	manifest: { version: string; repository?: { url: string } },
	tag?: string,
): { notes: string; changelog: string };
