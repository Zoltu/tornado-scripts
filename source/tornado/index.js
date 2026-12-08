import { promises as filesystem } from 'fs'

const assert = require('assert')
const snarkjs = require('snarkjs')
const crypto = require('crypto')
const circomlib = require('circomlib')
const buildGroth16 = require('websnark/src/groth16')
const circuit = require('./circuit.json')
const merkleTree = require('./lib/MerkleTree')
const websnarkUtils = require('websnark/src/utils')

/** Generate random number of specified byte length */
export const rbigint = (nbytes) => snarkjs.bigInt.leBuff2int(crypto.randomBytes(nbytes))

/** Compute pedersen hash */
const pedersenHash = (data) => circomlib.babyJub.unpackPoint(circomlib.pedersenHash.hash(data))[0]

/** BigNumber to hex string of specified length */
export function toHex(number, length = 32) {
	const str = number instanceof Buffer ? number.toString('hex') : BigInt(number).toString(16)
	return '0x' + str.padStart(length * 2, '0')
}

/**
 * Create deposit object from secret and nullifier
 */
export function createDeposit({ nullifier, secret }) {
	const deposit = { nullifier, secret }
	deposit.preimage = Buffer.concat([deposit.nullifier.leInt2Buff(31), deposit.secret.leInt2Buff(31)])
	deposit.commitment = pedersenHash(deposit.preimage)
	deposit.commitmentHex = toHex(deposit.commitment)
	deposit.nullifierHash = pedersenHash(deposit.nullifier.leInt2Buff(31))
	deposit.nullifierHex = toHex(deposit.nullifierHash)
	return deposit
}

/**
 * Generate SNARK proof for withdrawal
 * @param deposit Deposit object
 * @param recipient Funds recipient
 * @param relayer Relayer address
 * @param fee Relayer fee
 * @param refund Receive ether for exchanged tokens
 */
 export async function generateProof(tree, isSpent, deposit, amount, recipient, relayerAddress = 0n, fee = 0n, refund = 0n) {
	// groth16 initialises a lot of Promises that will never be resolved, that's why we need to use process.exit to terminate the CLI
	const groth16 = await buildGroth16()
	// websnark#4c0af6a (0.0.4) putBin's new Uint32Array(b) copies a Buffer element-wise, one 32-bit word per byte, so each r/s blinding limb keeps only 8 random bits and i32.set writes 32 words (128 bytes) into a 32-byte slot; hand it a byte-exact ArrayBuffer
	const originalPutBin = groth16.putBin.bind(groth16)
	groth16.putBin = (p, b) => originalPutBin(p, b instanceof Uint8Array ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b)
	const proving_key = await filesystem.readFile(`${__dirname}/proving-key.bin`)

	// Compute merkle proof of our commitment
	const { root, path_elements, path_index } = await generateMerkleProof(tree, isSpent, deposit, amount)

	// Prepare circuit input
	const input = {
		// Public snark inputs
		root: root,
		nullifierHash: deposit.nullifierHash,
		recipient: recipient,
		relayer: relayerAddress,
		fee: fee,
		refund: refund,

		// Private snark inputs
		nullifier: deposit.nullifier,
		secret: deposit.secret,
		pathElements: path_elements,
		pathIndices: path_index
	}

	console.log('Generating SNARK proof')
	console.time('Proof time')
	const proofData = await websnarkUtils.genWitnessAndProve(groth16, input, circuit, proving_key.buffer)
	const { proof } = websnarkUtils.toSolidityInput(proofData)
	console.timeEnd('Proof time')

	return { proof, root }
}

/**
 * Generate merkle tree for a deposit.
 * Download deposit events from the tornado, reconstructs merkle tree, finds our deposit leaf
 * in it and generates merkle proof
 * @param deposit Deposit object
 */
async function generateMerkleProof(tree, isSpent, deposit, amount) {
	// Validate that our data is correct
	assert(await isSpent(deposit.nullifierHash) === false, 'The note is already spent')
	const leafIndex = tree.getIndexByElement(deposit.commitment.toString(10))
	assert(leafIndex, 'The deposit is not found in the tree')
	console.log(`... done.`)

	// Compute merkle proof of our commitment
	return tree.path(leafIndex)
}

export async function generateMerkleTree(getDepositEvents, isKnownRoot, amount) {
	// Get all deposit events from smart contract and assemble merkle tree from them
	const cachedEvents = loadCachedEvents({ type: 'Deposit', amount })

	const startBlock = BigInt(cachedEvents.lastBlock) + 1n

	let rpcEvents = await getDepositEvents(startBlock)

	rpcEvents = rpcEvents.map(({ blockNumber, transactionHash, returnValues }) => {
		const { commitment, leafIndex, timestamp } = returnValues
		return {
			blockNumber,
			transactionHash,
			commitment,
			leafIndex: Number(leafIndex),
			timestamp
		}
	})

	const events = cachedEvents.events.concat(rpcEvents)
	for (let i = 1; i < events.length; ++i) {
		if (events[i].leafIndex !== events[i-1].leafIndex + 1) {
			await writeEventsToCache('deposit', amount, events.slice(0, i))
			throw new Error(`Missing index ${events[i-1].leafIndex + 1}.`)
		}
	}
	await writeEventsToCache('deposit', amount, events)
	console.log('events', events.length)

	console.log(`Building merkle tree...`)
	const leaves = events
		.sort((a, b) => a.leafIndex - b.leafIndex) // Sort events in chronological order
		.map((e, i, array) => {
			const index = e.leafIndex
			const commitment = BigInt(e.commitment)
			return commitment.toString(10)
		})
	const tree = new merkleTree(20, leaves)
	assert(await isKnownRoot(BigInt(await tree.root())) === true, 'Merkle tree is corrupted')
	return tree
}

function loadCachedEvents({ type, amount }) {
	try {
		const module = require(`${__dirname}/cache/${type.toLowerCase()}s_eth_${amount}.json`)
		if (module) {
			const events = module
			return { events, lastBlock: events[events.length - 1].blockNumber }
		}
	} catch (err) {
		throw new Error(`Method loadCachedEvents has error: ${err.message}`)
	}
}

async function writeEventsToCache(type, amount, events) {
	await filesystem.writeFile(`${__dirname}/cache/${type.toLowerCase()}s_eth_${amount}.json`, JSON.stringify(events, undefined, '\t'))
}
