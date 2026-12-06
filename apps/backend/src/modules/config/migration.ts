// This module is responsible for migrating the JSON config from the previous app (umbel-config.json) to this app's equivalent settings.json
// It will run on first boot after the update and coerce the values to the new schema if needed.
import path from 'node:path'
import fse from 'fs-extra'
import {ZodError} from 'zod'

import {writeWithBackup} from './fs-helpers.js'
import {APP_STATE_DIR, BITCOIN_CONF, SETTINGS_JSON, UMBREL_BITCOIN_CONF} from '../../lib/paths.js'
import {
	schemaForVersion,
	settingsMetadata,
	type SettingsSchema,
	type Option,
	DefaultValuesForVersion,
	resolveVersion,
	AVAILABLE_BITCOIN_KNOTS_VERSIONS,
	LATEST,
} from '#settings'

const LEGACY_CONFIG_PATH = path.join(APP_STATE_DIR, 'bitcoin-config.json')
const NEW_CONFIG_PATH = path.join(APP_STATE_DIR, 'settings.json')

// Normalise anything “boolean‑like” that may appear in the legacy file.
const toBool = (v: unknown): boolean => {
	if (typeof v === 'boolean') return v
	if (typeof v === 'number') return v === 1
	if (typeof v === 'string') {
		const s = v.trim().toLowerCase()
		if (s === 'true') return true
		if (s === 'false') return false
		if (s === '1') return true
		if (s === '0') return false
	}
	return false
}

// Coerce legacy string / number / boolean mixes into the correct runtime types expected by the new schema, using `settingsMetadata` as the single source of truth.
// Legacy values should already be stored as the correct types; however, this is a defensive measure in case users have manually edited the file or there are edge cases we aren't aware of in the old app.
function coerceFromMetadata(raw: Record<string, unknown>) {
	const out: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(raw)) {
		// ignore any unknown keys
		if (!(key in settingsMetadata)) continue

		const meta = settingsMetadata[key as keyof typeof settingsMetadata] as Option

		switch (meta.kind) {
			case 'number':
				out[key] = typeof value === 'string' ? Number(value) : value
				break
			case 'toggle':
				out[key] = toBool(value)
				break
			default:
				// 'multi' & 'select' need no coercion here
				out[key] = value
		}
	}
	return out
}

// Mapping of legacy config options to modern config options.
// Options with values that are 1-to-1 with the modern config options are included. Options that require logic to translate are handled below.
// These are listed in the same order as the old DEFAULT_ADVANCED_SETTINGS from the legacy app for ease of comparison
const LEGACY_TO_MODERN_MAP: Record<string, keyof SettingsSchema> = {
	// clearnet: mapped to onlynet[]
	torProxyForClearnet: 'proxy',
	// tor: mapped to onlynet[]
	// i2p: mapped to onlynet[]
	// incomingConnections: mapped to listen[]
	peerblockfilters: 'peerblockfilters',
	blockfilterindex: 'blockfilterindex',
	peerbloomfilters: 'peerbloomfilters',
	bantime: 'bantime',
	maxconnections: 'maxconnections',
	maxreceivebuffer: 'maxreceivebuffer',
	maxsendbuffer: 'maxsendbuffer',
	// maxtimeadjustment: no longer in bitcoind -help-debug
	peertimeout: 'peertimeout',
	timeout: 'timeout',
	maxuploadtarget: 'maxuploadtarget',
	cacheSizeMB: 'dbcache',
	// prune: handled above to deconstruct the pruneSizeGB value
	// mempoolFullRbf: no longer in bitcoind -help-debug
	coinstatsindex: 'coinstatsindex',
	datacarrier: 'datacarrier',
	datacarriersize: 'datacarriersize',
	permitbaremultisig: 'permitbaremultisig',
	rejectparasites: 'rejectparasites',
	rejecttokens: 'rejecttokens',
	permitbarepubkey: 'permitbarepubkey',
	datacarriercost: 'datacarriercost',
	acceptnonstddatacarrier: 'acceptnonstddatacarrier',
	blockmaxsize: 'blockmaxsize',
	blockmaxweight: 'blockmaxweight',
	blockreconstructionextratxn: 'blockreconstructionextratxn',
	maxmempool: 'maxmempool',
	mempoolexpiry: 'mempoolexpiry',
	persistmempool: 'persistmempool',
	maxorphantx: 'maxorphantx',
	// reindex: never actually used in previous app
	rest: 'rest',
	rpcworkqueue: 'rpcworkqueue',
	// network values in legacy app are one-to-one with chain (main, test, testnet4, signet, regtest)
	network: 'chain',
}

export async function migrateLegacyConfig(): Promise<SettingsSchema | undefined> {
	// If the old bitcoin-config.json doesn't exist, we don't need to migrate
	if (!(await fse.pathExists(LEGACY_CONFIG_PATH))) return

	const legacyConfig = await fse.readJson(LEGACY_CONFIG_PATH).catch((err) => {
		// throw a nicely formatted error message that is logged by the Fastify server logger
		const msg =
			err instanceof SyntaxError
				? '[migration] Invalid JSON in legacy bitcoin-config.json'
				: '[migration] Unable to read legacy bitcoin-config.json'
		throw new Error(`${msg}: ${err.message}`)
	})

	// First we translate the config options that are not 1-to-1
	const translated: Partial<SettingsSchema> = {
		// the legacy config split up the outgoing connections into separate keys for clearnet, tor, and i2p
		onlynet: [
			...(toBool(legacyConfig.clearnet) ? ['clearnet'] : []),
			...(toBool(legacyConfig.tor) ? ['tor'] : []),
			...(toBool(legacyConfig.i2p) ? ['i2p'] : []),
		],
		// the legacy config had a single incomingConnections key that was a boolean for whether to allow incoming connections on ALL networks
		listen: toBool(legacyConfig.incomingConnections) ? ['clearnet', 'tor', 'i2p'] : [],
		// only use the pruneSizeGB value if prune is enabled because pruning could be disabled in the old app even with a pruneSizeGB value set
		prune: toBool(legacyConfig.prune?.enabled) ? Number(legacyConfig.prune.pruneSizeGB) : 0,
	}

	// Then we translate the config options that are 1-to-1
	for (const [legacyKey, modernKey] of Object.entries(LEGACY_TO_MODERN_MAP)) {
		if (legacyKey in legacyConfig) translated[modernKey] = legacyConfig[legacyKey]
	}

	// defensively coerce the values to the new schema
	const coerced = coerceFromMetadata(translated)

	try {
		const latestVersion = resolveVersion(LATEST)
		const defaultValues = DefaultValuesForVersion(latestVersion)
		// Merge defaults for latest Bitcoin Knots version with coerced legacy values and validate against the
		// versioned schema to produce a clean, current settings.json
		const validated = schemaForVersion(LATEST).parse({
			...defaultValues,
			...coerced,
		})
		await writeWithBackup(NEW_CONFIG_PATH, JSON.stringify(validated, null, 2) + '\n')
		await fse.move(LEGACY_CONFIG_PATH, `${LEGACY_CONFIG_PATH}.bak`, {overwrite: false})
		return validated
	} catch (error) {
		if (error instanceof ZodError) {
			// This should be extremely rare because we defensively coerce the values to the new schema
			// but could still happen if, for example, the user manually edits the chain to an invalid value like "mainnet"
			const summary = error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ')
			throw new Error(`[migration] Validation of legacy config failed – ${summary}`)
		}
		throw new Error('[migration] Unexpected error during migration of legacy config', {cause: error as Error})
	}
}

export async function migrateBip110() {
	if (!(await fse.pathExists(SETTINGS_JSON))) return
	
	let config = await fse.readJson(SETTINGS_JSON).catch((err) => {
		const msg =
			err instanceof SyntaxError
				? '[migration] Invalid JSON in legacy bitcoin-config.json'
				: '[migration] Unable to read legacy bitcoin-config.json'
		throw new Error(`${msg}: ${err.message}`)
	})
	
	// This image ships one build. A version stored by an earlier image (Retropex's
	// picker offered Knots 29.x builds, and its "BIP110" choice) names a directory
	// that does not exist here, and the bitcoind manager refuses to start a version
	// that is not installed. Point any such value at the build this image ships.
	if (config.version !== "latest" && !(AVAILABLE_BITCOIN_KNOTS_VERSIONS as readonly string[]).includes(config.version)) {
		config.version = "latest"
		await writeWithBackup(SETTINGS_JSON, JSON.stringify(config, null, 2) + '\n')
	}
}

// Bitcoin Knots SHA256 32.x raised the -datacarriercost default from 1 to 2, and so did this app's
// UI default. A settings.json written by a 31.x image stores 1, which cannot be told apart from a
// deliberate choice, so it is raised to 2 once, when an image with this migration first starts
// (decisions/0026; the release notes tell anyone who wants 1 to set it again). A marker file makes
// it run once: a later 1 set by the user stays.
export async function migrateDatacarriercost32() {
	const marker = path.join(APP_STATE_DIR, '.migrated-datacarriercost-32')
	if (await fse.pathExists(marker)) return
	if (await fse.pathExists(SETTINGS_JSON)) {
		const config = await fse.readJson(SETTINGS_JSON).catch((err) => {
			const msg =
				err instanceof SyntaxError ? '[migration] Invalid JSON in settings.json' : '[migration] Unable to read settings.json'
			throw new Error(`${msg}: ${err.message}`)
		})
		if (Number(config.datacarriercost) === 1) {
			config.datacarriercost = 2
			await writeWithBackup(SETTINGS_JSON, JSON.stringify(config, null, 2) + '\n')
		}
	}
	await fse.writeFile(marker, new Date().toISOString() + '\n')
}

// bitcoind reads -bytespersigop, -bytespersigopstrict and -maxscriptsize into an unsigned 32-bit
// variable. Up to 32.1.knots-sha256.20261113 it parsed the decimal text as a saturating signed 64-bit
// integer (leading digits only, an optional sign) and kept the low 32 bits, so -1 meant no limit;
// from knots#298 on, the node refuses to start with a value outside 0..4294967295. A stored value is
// replaced by the one the old node had in effect, so the update keeps behaviour and the node starts.
// No marker: a value in range is never touched.
const UINT32_OPTIONS = new Set(['bytespersigop', 'bytespersigopstrict', 'maxscriptsize'])
const INT64_MIN = -(1n << 63n)
const INT64_MAX = -INT64_MIN - 1n
function legacyInt64(value: string): bigint {
	const n = BigInt(/^[+-]?[0-9]+/.exec(value.trim())?.[0] ?? '0')
	return n < INT64_MIN ? INT64_MIN : n > INT64_MAX ? INT64_MAX : n
}
export function legacyUint32(value: string): string {
	return BigInt.asUintN(32, legacyInt64(value)).toString()
}

// -limitclustersize is in kvB and bitcoind multiplies it by 1000. The old node did so unchecked and the
// cluster code reads the limit as unsigned, so a negative (or overflowing) value meant no cluster size
// limit; the node now refuses one. Such a limit is written as the largest one the mempool budgets allow
// (maxmempool must hold 40 clusters: maxmempool MB * 25 kvB), followed by AUTO_CLUSTER_SIZE. Reading the
// note back restores "no limit", so every later save recomputes the limit from the settings in effect:
// lowering Max mempool size or turning on Blocks only cannot leave a limit the node refuses. A limit
// without the note is the user's own and is never changed. The budgets are every maxmempool in the
// custom options and the settings' own file, the default 300 MB for a network without one, and Blocks
// only's 5 MB default for a network that turns it on without a maxmempool; the smallest decides.
export const AUTO_CLUSTER_SIZE =
	'automatic: no cluster size limit before knots#298, now the largest maxmempool allows'
const CLUSTER_SIZE_KVB_MAX = INT64_MAX / 1000n
const CLUSTER_SIZE_KVB_MAX_FOR_MEMPOOL = INT64_MAX / 40_000n
const DEFAULT_MAXMEMPOOL_MB = 300n
const BLOCKS_ONLY_MAXMEMPOOL_MB = 5n
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const configFlag = (value: string) => value === '' || legacyInt64(value) !== 0n

type ConfEntry = {scope: string | null; option: string; key: string; value: string; comment: string}
type ConfLine = {line: string; entry?: ConfEntry}
function parseConf(text: string): ConfLine[] {
	let section: string | null = null
	return text.split('\n').map((line) => {
		const [entry, ...comment] = line.split('#').map((part) => part.trim())
		if (entry.startsWith('[') && entry.endsWith(']')) {
			section = entry.slice(1, -1)
			return {line}
		}
		const eq = entry.indexOf('=')
		if (eq === -1) return {line}
		const key = entry.slice(0, eq).trim()
		const dot = section === null ? key.indexOf('.') : -1
		const scope = dot < 0 ? section : key.slice(0, dot)
		return {line, entry: {scope, option: key.slice(dot + 1), key, value: entry.slice(eq + 1).trim(), comment: comment.join('#')}}
	})
}

export function largestClusterSizeKvb(entries: ConfEntry[]): string {
	const budgetScopes = new Set<string | null>()
	const blocksOnlyScopes = new Set<string | null>()
	let smallest: bigint | undefined
	for (const {scope, option, value} of entries) {
		if (option === 'maxmempool' || option === 'nomaxmempool') {
			budgetScopes.add(scope)
			const mb = option === 'maxmempool' ? legacyInt64(value) : BigInt(!configFlag(value))
			if (mb > 0n) smallest = min(smallest ?? mb, mb)
		} else if ((option === 'blocksonly' || option === 'noblocksonly') && configFlag(value) === (option === 'blocksonly')) {
			blocksOnlyScopes.add(scope)
		}
	}
	if (!budgetScopes.has(null)) {
		const blocksOnlyDefault = [...blocksOnlyScopes].some((scope) => !budgetScopes.has(scope))
		const mb = blocksOnlyDefault ? BLOCKS_ONLY_MAXMEMPOOL_MB : DEFAULT_MAXMEMPOOL_MB
		smallest = min(smallest ?? mb, mb)
	}
	return min(((smallest ?? DEFAULT_MAXMEMPOOL_MB) * 1_000_000n) / 40_000n, CLUSTER_SIZE_KVB_MAX_FOR_MEMPOOL).toString()
}

// The settings form: only maxscriptsize is a setting here.
export async function migrateUint32Options() {
	if (!(await fse.pathExists(SETTINGS_JSON))) return
	const config = await fse.readJson(SETTINGS_JSON).catch((err) => {
		const msg =
			err instanceof SyntaxError ? '[migration] Invalid JSON in settings.json' : '[migration] Unable to read settings.json'
		throw new Error(`${msg}: ${err.message}`)
	})
	const v = config['maxscriptsize']
	if (v === undefined || v === null || v === '') return
	const w = Number(legacyUint32(String(v)))
	if (w !== Number(v)) {
		config['maxscriptsize'] = w
		await writeWithBackup(SETTINGS_JSON, JSON.stringify(config, null, 2) + '\n')
	}
}

// The custom options (the user's own lines in bitcoin.conf): bytespersigop, bytespersigopstrict,
// maxscriptsize and limitclustersize at the top level, with a network prefix (main.maxscriptsize) or
// inside a [section]. Only those values are rewritten; every other line, and the rest of each rewritten
// line's text before its comment, is kept. settingsConf is umbrel-bitcoin.conf, which the custom
// options include, so its maxmempool and blocksonly count towards the budgets.
export function rewriteRangeLines(text: string, settingsConf = ''): string {
	const lines = parseConf(text)
	const budgetEntries = [...lines, ...parseConf(settingsConf)].flatMap(({entry}) => (entry ? [entry] : []))
	let largest: string | undefined
	return lines
		.map(({line, entry}) => {
			if (!entry) return line
			const {key, value, option, comment} = entry
			if (UINT32_OPTIONS.has(option)) {
				const wrapped = legacyUint32(value)
				return wrapped === value ? line : `${key}=${wrapped}${comment ? ` # ${comment}` : ''}`
			}
			if (option !== 'limitclustersize') return line
			const kvb = legacyInt64(value)
			if (comment !== AUTO_CLUSTER_SIZE && kvb >= 0n && kvb <= CLUSTER_SIZE_KVB_MAX) return line
			largest ??= largestClusterSizeKvb(budgetEntries)
			return `${key}=${largest} # ${AUTO_CLUSTER_SIZE}`
		})
		.join('\n')
}

// Run whenever the settings' own file is written (start, settings save, restore defaults) and after the
// custom options are edited, so an automatic cluster size limit always follows the settings in effect.
export async function repairCustomOptions() {
	if (!(await fse.pathExists(BITCOIN_CONF))) return
	const text = await fse.readFile(BITCOIN_CONF, 'utf8')
	const settingsConf = await fse.readFile(UMBREL_BITCOIN_CONF, 'utf8').catch(() => '')
	const rewritten = rewriteRangeLines(text, settingsConf)
	if (rewritten !== text) await writeWithBackup(BITCOIN_CONF, rewritten)
}

// Previous app's bitcoin-config.json for reference:

// const DEFAULT_ADVANCED_SETTINGS = {
//   clearnet: true,
//   torProxyForClearnet: false,
//   tor: true,
//   i2p: true,
//   incomingConnections: false,
//   peerblockfilters: true,
//   blockfilterindex: true,
//   peerbloomfilters: false,
//   bantime: 86400,
//   maxconnections: 125,
//   maxreceivebuffer: 5000,
//   maxsendbuffer: 1000,
//   maxtimeadjustment: 4200,
//   peertimeout: 60,
//   timeout: 5000,
//   maxuploadtarget: 0,
//   cacheSizeMB: 450,
//   prune: {
//     enabled: false,
//     pruneSizeGB: 300,
//   },
//   mempoolFullRbf: true,
//   datacarrier: true,
//   datacarriersize: 83,
//   permitbaremultisig: true,
//   maxmempool: 300,
//   mempoolexpiry: 336,
//   persistmempool: true,
//   maxorphantx: 100,
//   reindex: false,
//   rest: false,
//   rpcworkqueue: 128,
//   network: constants.BITCOIN_DEFAULT_NETWORK
// }
