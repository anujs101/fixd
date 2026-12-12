// The candidate values are selected from the fixed ordered-export fixture.
export function exportRows(rows: string[], config: { dedup: boolean; sort: boolean; emit: boolean }): string[] {
    const output = config.emit ? [...rows] : [];
    const unique = config.dedup ? [...new Set(output)] : output;
    return config.sort ? unique.sort() : unique;
}
