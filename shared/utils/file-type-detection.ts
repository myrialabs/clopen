import { ALL_BINARY_EXTENSIONS } from '$shared/constants/binary-extensions';
import { isBinaryBytes, SNIFF_SAMPLE_BYTES } from '$shared/utils/binary-sniff';
import { debug } from '$shared/utils/logger';

/**
 * Whether a file holds text a person can read and edit. A known binary
 * extension settles it; anything else is judged by its first bytes, so a
 * file named for text but holding bytes — or an APK, whose extension we
 * don't list — still ends up the right side.
 */
export async function isTextFile(filePath: string): Promise<boolean> {
	try {
		const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
		if (ALL_BINARY_EXTENSIONS.has(ext)) {
			return false;
		}
		const sample = new Uint8Array(await Bun.file(filePath).slice(0, SNIFF_SAMPLE_BYTES).arrayBuffer());
		return !isBinaryBytes(sample);
	} catch (error) {
		debug.error('file', 'Error checking if file is text:', error);
		return false;
	}
}

/**
 * Check if buffer might be UTF-16
 */
function isLikelyUTF16(buffer: Buffer): boolean {
	// Check for BOM
	if (buffer.length >= 2) {
		if ((buffer[0] === 0xFF && buffer[1] === 0xFE) || 
			(buffer[0] === 0xFE && buffer[1] === 0xFF)) {
			return true;
		}
	}
	
	// Check for alternating null pattern
	let evenNulls = 0;
	let oddNulls = 0;
	
	for (let i = 0; i < Math.min(200, buffer.length); i++) {
		if (buffer[i] === 0) {
			if (i % 2 === 0) evenNulls++;
			else oddNulls++;
		}
	}
	
	// UTF-16 has nulls mostly on one side
	return Math.abs(evenNulls - oddNulls) > (evenNulls + oddNulls) * 0.6;
}

/**
 * Auto-detect encoding and read file content
 */
export async function readFileWithEncoding(filePath: string): Promise<{ content: string; detectedEncoding: string }> {
	try {
		const file = Bun.file(filePath);
		const buffer = Buffer.from(await file.arrayBuffer());
		
		// Check BOM for encoding
		if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
			return {
				content: buffer.subarray(3).toString('utf8'),
				detectedEncoding: 'utf-8'
			};
		}
		
		if (buffer.length >= 2) {
			if (buffer[0] === 0xFF && buffer[1] === 0xFE) {
				return {
					content: buffer.subarray(2).toString('utf16le'),
					detectedEncoding: 'utf16le'
				};
			}
			if (buffer[0] === 0xFE && buffer[1] === 0xFF) {
				// Convert UTF-16 BE to LE
				const swapped = Buffer.alloc(buffer.length - 2);
				for (let i = 2; i < buffer.length - 1; i += 2) {
					swapped[i - 2] = buffer[i + 1];
					swapped[i - 1] = buffer[i];
				}
				return {
					content: swapped.toString('utf16le'),
					detectedEncoding: 'utf16be'
				};
			}
		}
		
		// Try UTF-8, fallback to latin1 if invalid
		const utf8Content = buffer.toString('utf8');
		if (!utf8Content.includes('\ufffd')) {
			return { content: utf8Content, detectedEncoding: 'utf-8' };
		}
		
		// Check if it's UTF-16 without BOM
		if (isLikelyUTF16(buffer)) {
			return {
				content: buffer.toString('utf16le'),
				detectedEncoding: 'utf16le'
			};
		}
		
		// Fallback to latin1
		return {
			content: buffer.toString('latin1'),
			detectedEncoding: 'latin1'
		};
		
	} catch (error) {
		debug.error('file', 'Error reading file with encoding:', error);
		const file = Bun.file(filePath);
		const buffer = Buffer.from(await file.arrayBuffer());
		return {
			content: buffer.toString('latin1'),
			detectedEncoding: 'latin1'
		};
	}
}