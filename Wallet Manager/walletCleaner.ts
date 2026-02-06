import { 
  Raydium, 
  TxVersion,
  CurveCalculator,
  Percent
} from '@raydium-io/raydium-sdk-v2'
import { 
  Connection, 
  Keypair, 
  PublicKey, 
  TransactionMessage, 
  VersionedTransaction,
  ComputeBudgetProgram,
  SystemProgram,
  Transaction
} from '@solana/web3.js'
import { 
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction
} from '@solana/spl-token'
import { searcherClient } from 'jito-ts/dist/sdk/block-engine/searcher'
import { Bundle } from 'jito-ts/dist/sdk/block-engine/types'
import BN from 'bn.js'
import bs58 from 'bs58'
import { readFileSync } from 'fs'
import { CONFIG } from './config'

// ═══════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════
const CLEANER_CONFIG = {
  BUYERS_PER_BUNDLE: 3,        // Number of buyers per bundle
  DELAY_BETWEEN_BUNDLES: 2000, // Delay between bundles in ms
  MAX_BUNDLE_RETRIES: 3,       // Max retries per bundle
  SIMULATION_ENABLED: true,    // Enable transaction simulation
  
  // Buyer distribution variance (e.g., 5% means buyers get 33±5% each for 3 buyers)
  BUYER_VARIANCE_PERCENT: 5,
  
  // Minimum SOL to keep in buyer wallets for fees
  MIN_SOL_TO_KEEP: 0.005,      // Keep at least 0.005 SOL for fees
}

// ═══════════════════════════════════════════════════════════════════════════
// UTILS
// ═══════════════════════════════════════════════════════════════════════════
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Rate limiting for Jito
let lastJitoCall = Date.now()
async function ensureJitoDelay() {
  const now = Date.now()
  const timeSinceLastCall = now - lastJitoCall
  const minDelay = 1200
  
  if (timeSinceLastCall < minDelay) {
    const waitTime = minDelay - timeSinceLastCall
    console.log(`  ⏳ Rate limit cooldown: ${waitTime}ms...`)
    await sleep(waitTime)
  }
  lastJitoCall = Date.now()
}

// Load wallets from JSON file
function loadWallets(filePath: string): Keypair[] {
  try {
    const fileContent = readFileSync(filePath, 'utf8')
    const keys = JSON.parse(fileContent) as string[]
    
    return keys.map((key, index) => {
      try {
        return Keypair.fromSecretKey(bs58.decode(key))
      } catch (e) {
        throw new Error(`Invalid key at index ${index} in ${filePath}`)
      }
    })
  } catch (e: any) {
    throw new Error(`Failed to load wallets from ${filePath}: ${e.message}`)
  }
}

// Convert Transaction to VersionedTransaction
function toVersionedTx(tx: Transaction, blockhash: string, signers: Keypair[]): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: tx.feePayer || signers[0].publicKey,
    recentBlockhash: blockhash,
    instructions: tx.instructions
  }).compileToLegacyMessage()
  const vtx = new VersionedTransaction(message)
  vtx.sign(signers)
  return vtx
}

// Wait for Jito leader
async function waitForJitoLeader(jitoClient: any): Promise<boolean> {
  console.log('  ⏳ Checking Jito leader...')
  let attempts = 0
  const maxAttempts = 20
  
  while (attempts < maxAttempts) {
    try {
      await ensureJitoDelay()
      
      const leader = await jitoClient.getNextScheduledLeader()
      if (leader.ok) {
        const slotsUntilLeader = leader.value.nextLeaderSlot - leader.value.currentSlot
        
        if (slotsUntilLeader <= 2) {
          console.log('  ✅ Leader slot ready!')
          return true
        }
        
        if (slotsUntilLeader > 10) {
          await sleep(2000)
        } else {
          await sleep(1000)
        }
      }
    } catch (e) {
      await sleep(2000)
    }
    attempts++
  }
  
  console.log('  ⚠️ Proceeding without optimal leader slot')
  return false
}

// Generate buyer token percentages that sum to 100%
function generateBuyerTokenPercentages(numBuyers: number): number[] {
  if (numBuyers === 0) return []
  if (numBuyers === 1) return [100]
  
  const basePercent = 100 / numBuyers
  const percentages: number[] = []
  let total = 0
  
  // Generate random percentages with variance
  for (let i = 0; i < numBuyers - 1; i++) {
    const variance = (Math.random() - 0.5) * 2 * CLEANER_CONFIG.BUYER_VARIANCE_PERCENT
    const percent = Math.max(10, Math.min(90, basePercent + variance))
    percentages.push(percent)
    total += percent
  }
  
  // Last buyer gets the remainder to ensure exactly 100%
  percentages.push(100 - total)
  
  return percentages
}

// ═══════════════════════════════════════════════════════════════════════════
// BUILD SELL TRANSACTION
// ═══════════════════════════════════════════════════════════════════════════
async function buildSellTransaction(
  seller: Keypair,
  raydiumSeller: Raydium,
  poolInfo: any,
  poolKeys: any,
  rpcData: any,
  sellAmount: BN,
  tokenDecimals: number,
  isTokenBase: boolean,
  blockhash: string,
  connection: Connection
): Promise<{ tx: VersionedTransaction | null, solReceived: BN }> {
  
  try {
    console.log(`  🔴 Seller ${seller.publicKey.toBase58().slice(0, 8)}...`)
    console.log(`     Selling: ${sellAmount.toNumber() / (10 ** tokenDecimals)} tokens`)
    
    // Calculate reserves
    const solReserve = isTokenBase ? rpcData.quoteReserve : rpcData.baseReserve
    const tokenReserve = isTokenBase ? rpcData.baseReserve : rpcData.quoteReserve
    
    // Calculate swap result
    const sellSwapResult = CurveCalculator.swap(
      sellAmount,
      tokenReserve,
      solReserve,
      rpcData.configInfo!.tradeFeeRate
    )
    
    const solFromSell = sellSwapResult.destinationAmountSwapped
    console.log(`     Expected SOL received: ${solFromSell.toNumber() / 1e9}`)
    
    // Build transaction
    const sellData = await raydiumSeller.cpmm.swap({
      poolInfo,
      poolKeys,
      inputAmount: sellAmount,
      swapResult: sellSwapResult,
      slippage: 0.99, // 99% slippage
      baseIn: isTokenBase,
      txVersion: TxVersion.LEGACY,
      computeBudgetConfig: {
        units: CONFIG.COMPUTE_UNITS,
        microLamports: CONFIG.PRIORITY_FEE
      }
    })
    
    const sellTx = toVersionedTx(sellData.transaction, blockhash, [seller])
    
    // Simulate if enabled
    if (CLEANER_CONFIG.SIMULATION_ENABLED) {
      console.log(`     🔍 Simulating sell...`)
      const sim = await connection.simulateTransaction(sellTx, {
        commitment: 'confirmed',
        sigVerify: false
      })
      
      if (sim.value.err) {
        console.log(`     ❌ Simulation failed: ${JSON.stringify(sim.value.err)}`)
        return { tx: null, solReceived: new BN(0) }
      }
      console.log(`     ✅ Simulation passed`)
    }
    
    return { tx: sellTx, solReceived: solFromSell }
    
  } catch (e: any) {
    console.log(`     ❌ Error: ${e.message}`)
    return { tx: null, solReceived: new BN(0) }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// BUILD BUY TRANSACTION (buying specific amount of tokens)
// ═══════════════════════════════════════════════════════════════════════════
async function buildBuyTransactionForTokens(
  buyer: Keypair,
  buyerIndex: number,
  raydiumBuyer: Raydium,
  poolInfo: any,
  poolKeys: any,
  targetTokens: BN,  // Amount of tokens to buy
  currentSolReserve: BN,
  currentTokenReserve: BN,
  tokenDecimals: number,
  isTokenBase: boolean,
  blockhash: string,
  connection: Connection,
  tradeFeeRate: BN
): Promise<{ tx: VersionedTransaction | null, solSpent: BN, tokensReceived: BN }> {
  
  try {
    console.log(`  🟢 Buyer ${buyerIndex}: ${buyer.publicKey.toBase58().slice(0, 8)}...`)
    console.log(`     Target tokens: ${targetTokens.toNumber() / (10 ** tokenDecimals)}`)
    
    // Calculate how much SOL is needed to buy the target tokens
    // Using reverse calculation: how much input (SOL) needed for desired output (tokens)
    const solNeeded = CurveCalculator.swap(
      targetTokens,
      currentTokenReserve,
      currentSolReserve,
      tradeFeeRate
    ).destinationAmountSwapped
    
    // Add a small buffer (1%) for slippage
    const solWithBuffer = solNeeded.muln(101).divn(100)
    
    console.log(`     SOL needed: ~${solWithBuffer.toNumber() / 1e9}`)
    
    // Check buyer balance
    const buyerBalance = await connection.getBalance(buyer.publicKey)
    const minRequired = solWithBuffer.toNumber() + CLEANER_CONFIG.MIN_SOL_TO_KEEP * 1e9
    
    if (buyerBalance < minRequired) {
      console.log(`     ❌ Insufficient balance: has ${buyerBalance / 1e9}, needs ${minRequired / 1e9}`)
      return { tx: null, solSpent: new BN(0), tokensReceived: new BN(0) }
    }
    
    // Calculate actual swap
    const buySwapResult = CurveCalculator.swap(
      solWithBuffer,
      currentSolReserve,
      currentTokenReserve,
      tradeFeeRate
    )
    
    const actualTokens = buySwapResult.destinationAmountSwapped
    console.log(`     Actual tokens: ${actualTokens.toNumber() / (10 ** tokenDecimals)}`)
    
    // Build transaction
    const buyData = await raydiumBuyer.cpmm.swap({
      poolInfo,
      poolKeys,
      inputAmount: solWithBuffer,
      swapResult: buySwapResult,
      slippage: 0.99, // 99% slippage
      baseIn: !isTokenBase, // Buying with SOL
      txVersion: TxVersion.LEGACY,
      computeBudgetConfig: {
        units: CONFIG.COMPUTE_UNITS,
        microLamports: CONFIG.PRIORITY_FEE
      }
    })
    
    // Check if buyer needs ATA
    const tokenMint = new PublicKey(CONFIG.TOKEN_ADDRESS)
    const buyerAta = getAssociatedTokenAddressSync(tokenMint, buyer.publicKey)
    const ataInfo = await connection.getAccountInfo(buyerAta)
    
    if (!ataInfo) {
      buyData.transaction.instructions.unshift(
        createAssociatedTokenAccountIdempotentInstruction(
          buyer.publicKey,
          buyerAta,
          buyer.publicKey,
          tokenMint
        )
      )
      console.log(`     📝 Creating ATA`)
    }
    
    const buyTx = toVersionedTx(buyData.transaction, blockhash, [buyer])
    
    // Simulate if enabled
    if (CLEANER_CONFIG.SIMULATION_ENABLED) {
      console.log(`     🔍 Simulating buy...`)
      const sim = await connection.simulateTransaction(buyTx, {
        commitment: 'confirmed',
        sigVerify: false
      })
      
      if (sim.value.err) {
        console.log(`     ❌ Simulation failed: ${JSON.stringify(sim.value.err)}`)
        return { tx: null, solSpent: new BN(0), tokensReceived: new BN(0) }
      }
      console.log(`     ✅ Simulation passed`)
    }
    
    return { tx: buyTx, solSpent: solWithBuffer, tokensReceived: actualTokens }
    
  } catch (e: any) {
    console.log(`     ❌ Error: ${e.message}`)
    return { tx: null, solSpent: new BN(0), tokensReceived: new BN(0) }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// PROCESS BUNDLE
// ═══════════════════════════════════════════════════════════════════════════
async function processBundle(
  bundleNumber: number,
  seller: Keypair,
  buyers: Keypair[],
  connection: Connection,
  jitoClient: any,
  tipAddresses: string[]
): Promise<boolean> {
  
  console.log(`\n${'═'.repeat(50)}`)
  console.log(`📦 BUNDLE ${bundleNumber}`)
  console.log(`${'═'.repeat(50)}`)
  console.log(`Seller: ${seller.publicKey.toBase58()}`)
  console.log(`Buyers: ${buyers.length}`)
  
  try {
    // Check seller token balance
    const tokenMint = new PublicKey(CONFIG.TOKEN_ADDRESS)
    const sellerAta = getAssociatedTokenAddressSync(tokenMint, seller.publicKey)
    
    let sellerTokens = 0
    let tokenDecimals = 9
    
    try {
      const tokenAccount = await connection.getTokenAccountBalance(sellerAta)
      sellerTokens = Number(tokenAccount.value.amount)
      tokenDecimals = tokenAccount.value.decimals
      console.log(`Seller tokens: ${tokenAccount.value.uiAmountString}`)
    } catch {
      console.log('❌ Seller has no token account')
      return false
    }
    
    if (sellerTokens === 0) {
      console.log('❌ Seller has 0 tokens, skipping')
      return false
    }
    
    // Check seller SOL balance for tip
    const sellerSol = await connection.getBalance(seller.publicKey)
    if (sellerSol < CONFIG.JITO_TIP_AMOUNT + 0.002 * 1e9) {
      console.log(`❌ Seller needs ${(CONFIG.JITO_TIP_AMOUNT + 0.002 * 1e9) / 1e9} SOL for tip + fees`)
      console.log(`   Current balance: ${sellerSol / 1e9} SOL`)
      return false
    }
    console.log(`Seller SOL: ${sellerSol / 1e9} (will pay ${CONFIG.JITO_TIP_AMOUNT / 1e9} SOL tip)`)
    
    // Initialize Raydium instances
    console.log('\n⏳ Initializing Raydium instances...')
    const raydiumSeller = await Raydium.load({
      connection,
      owner: seller,
      disableFeatureCheck: true,
      disableLoadToken: false
    })
    
    const raydiumBuyers = await Promise.all(
      buyers.map(buyer => 
        Raydium.load({
          connection,
          owner: buyer,
          disableFeatureCheck: true,
          disableLoadToken: false
        })
      )
    )
    
    // Get pool info
    const { poolInfo, poolKeys, rpcData } = await raydiumSeller.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
    const isTokenBase = poolInfo.mintA.address === CONFIG.TOKEN_ADDRESS
    
    console.log(`\n📊 Pool state:`)
    const solReserve = isTokenBase ? rpcData.quoteReserve : rpcData.baseReserve
    const tokenReserve = isTokenBase ? rpcData.baseReserve : rpcData.quoteReserve
    console.log(`  SOL: ${Number(solReserve) / 1e9}`)
    console.log(`  Tokens: ${Number(tokenReserve) / (10 ** tokenDecimals)}`)
    
    // Get blockhash
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed')
    console.log(`Blockhash: ${blockhash.slice(0, 8)}...`)
    
    const transactions: VersionedTransaction[] = []
    
    // Build sell transaction
    console.log('\n🔴 Building sell transaction...')
    const sellAmount = new BN(sellerTokens)
    const { tx: sellTx, solReceived } = await buildSellTransaction(
      seller,
      raydiumSeller,
      poolInfo,
      poolKeys,
      rpcData,
      sellAmount,
      tokenDecimals,
      isTokenBase,
      blockhash,
      connection
    )
    
    if (!sellTx || solReceived.isZero()) {
      console.log('❌ Failed to build sell transaction')
      return false
    }
    
    transactions.push(sellTx)
    
    // Update reserves after sell
    let currentSolReserve = solReserve.sub(solReceived)
    let currentTokenReserve = tokenReserve.add(sellAmount)
    
    // Generate buyer token distribution (splitting the sold tokens)
    const buyerPercentages = generateBuyerTokenPercentages(buyers.length)
    console.log(`\n💰 Token distribution: ${buyerPercentages.map((p, i) => `Buyer ${i + 1}: ${p.toFixed(1)}%`).join(', ')}`)
    console.log(`   Total tokens to rebuy: ${sellAmount.toNumber() / (10 ** tokenDecimals)}`)
    
    // Calculate token amounts for each buyer
    const buyerTokenAmounts = buyerPercentages.map(percent => 
      sellAmount.muln(percent).divn(100)
    )
    
    // Build buy transactions
    console.log('\n🟢 Building buy transactions (rebuying sold tokens)...')
    const successfulBuyers: { buyer: Keypair, solSpent: BN, tokensReceived: BN }[] = []
    
    for (let i = 0; i < buyers.length; i++) {
      const targetTokens = buyerTokenAmounts[i]
      
      const { tx: buyTx, solSpent, tokensReceived } = await buildBuyTransactionForTokens(
        buyers[i],
        i + 1,
        raydiumBuyers[i],
        poolInfo,
        poolKeys,
        targetTokens,
        currentSolReserve,
        currentTokenReserve,
        tokenDecimals,
        isTokenBase,
        blockhash,
        connection,
        rpcData.configInfo!.tradeFeeRate
      )
      
      if (!buyTx) {
        console.log(`  ⚠️ Skipping buyer ${i + 1}`)
        continue
      }
      
      transactions.push(buyTx)
      successfulBuyers.push({ buyer: buyers[i], solSpent, tokensReceived })
      
      // Update reserves for next buyer
      currentSolReserve = currentSolReserve.add(solSpent)
      currentTokenReserve = currentTokenReserve.sub(tokensReceived)
      
      await sleep(50) // Avoid RPC exhaustion
    }
    
    if (transactions.length < 2) {
      console.log('❌ Not enough valid transactions for bundle (need at least 1 sell + 1 buy)')
      return false
    }
    
    // Add tip transaction (seller pays)
    console.log('\n💸 Adding tip transaction...')
    const tipTx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: seller.publicKey,
        recentBlockhash: blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CONFIG.PRIORITY_FEE }),
          SystemProgram.transfer({
            fromPubkey: seller.publicKey,
            toPubkey: new PublicKey(tipAddresses[Math.floor(Math.random() * tipAddresses.length)]),
            lamports: CONFIG.JITO_TIP_AMOUNT
          })
        ]
      }).compileToLegacyMessage()
    )
    tipTx.sign([seller])
    transactions.push(tipTx)
    
    // Summary
    console.log(`\n📦 Bundle summary:`)
    console.log(`   • 1 sell transaction (${sellAmount.toNumber() / (10 ** tokenDecimals)} tokens → ${solReceived.toNumber() / 1e9} SOL)`)
    console.log(`   • ${successfulBuyers.length} buy transactions (rebuying tokens)`)
    for (let i = 0; i < successfulBuyers.length; i++) {
      const { solSpent, tokensReceived } = successfulBuyers[i]
      const percent = (tokensReceived.toNumber() / sellAmount.toNumber() * 100).toFixed(1)
      console.log(`     - Buyer ${i + 1}: ${solSpent.toNumber() / 1e9} SOL → ${tokensReceived.toNumber() / (10 ** tokenDecimals)} tokens (${percent}%)`)
    }
    console.log(`   • 1 tip transaction (${CONFIG.JITO_TIP_AMOUNT / 1e9} SOL paid by seller)`)
    console.log(`   • Total: ${transactions.length} transactions`)
    
    // Calculate totals
    const totalTokensRebought = successfulBuyers.reduce((sum, b) => sum.add(b.tokensReceived), new BN(0))
    const rebuyPercentage = (totalTokensRebought.toNumber() / sellAmount.toNumber() * 100).toFixed(1)
    console.log(`\n📊 Rebuy summary:`)
    console.log(`   Tokens sold: ${sellAmount.toNumber() / (10 ** tokenDecimals)}`)
    console.log(`   Tokens rebought: ${totalTokensRebought.toNumber() / (10 ** tokenDecimals)} (${rebuyPercentage}%)`)
    
    // Wait for Jito leader
    await waitForJitoLeader(jitoClient)
    
    // Check blockhash validity
    const currentHeight = await connection.getBlockHeight()
    if (currentHeight > lastValidBlockHeight - 50) {
      console.log('❌ Blockhash expired')
      return false
    }
    
    // Send bundle with retries
    console.log('\n📤 Sending bundle to Jito...')
    const bundle = new Bundle(transactions, transactions.length)
    
    for (let retry = 0; retry < CLEANER_CONFIG.MAX_BUNDLE_RETRIES; retry++) {
      try {
        if (retry > 0) {
          console.log(`  Retry ${retry}/${CLEANER_CONFIG.MAX_BUNDLE_RETRIES}...`)
          await sleep(2000 * retry)
        }
        
        await ensureJitoDelay()
        const result = await jitoClient.sendBundle(bundle)
        
        if (result.ok) {
          console.log(`✅ Bundle sent: ${result.value}`)
          console.log(`   Track: https://explorer.jito.wtf/bundle/${result.value}`)
          return true
        } else {
          console.error(`❌ Bundle failed:`, result.error)
          if (result.error?.toString().includes('Rate limit')) {
            await sleep(5000)
          }
        }
      } catch (e: any) {
        console.error(`   Exception:`, e.message)
      }
    }
    
    return false
    
  } catch (e: any) {
    console.error(`❌ Bundle ${bundleNumber} error:`, e.message)
    return false
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN FUNCTION
// ═══════════════════════════════════════════════════════════════════════════
async function main() {
  console.log('🎲 Multi-Bundle Wallet Cleaner')
  console.log('━'.repeat(50))
  console.log(`Pool: ${CONFIG.POOL_ID}`)
  console.log(`Token: ${CONFIG.TOKEN_ADDRESS}`)
  console.log(`Buyers per bundle: ${CLEANER_CONFIG.BUYERS_PER_BUNDLE}`)
  console.log(`Token distribution variance: ±${CLEANER_CONFIG.BUYER_VARIANCE_PERCENT}%`)
  console.log('━'.repeat(50))
  
  const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
  
  // Load wallets
  console.log('\n📂 Loading wallets...')
  let sellers: Keypair[] = []
  let buyers: Keypair[] = []
  
  try {
    sellers = loadWallets('./sellers.json')
    console.log(`✅ Loaded ${sellers.length} sellers`)
  } catch (e: any) {
    console.error(`❌ Failed to load sellers: ${e.message}`)
    return
  }
  
  try {
    buyers = loadWallets('./buyers.json')
    console.log(`✅ Loaded ${buyers.length} buyers`)
  } catch (e: any) {
    console.error(`❌ Failed to load buyers: ${e.message}`)
    return
  }
  
  if (sellers.length === 0) {
    console.log('❌ No sellers found')
    return
  }
  
  if (buyers.length === 0) {
    console.log('❌ No buyers found')
    return
  }
  
  // Calculate bundle distribution
  const totalBundles = sellers.length
  const buyersNeeded = sellers.length * CLEANER_CONFIG.BUYERS_PER_BUNDLE
  
  console.log(`\n📊 Bundle planning:`)
  console.log(`   • Total bundles: ${totalBundles}`)
  console.log(`   • Buyers needed: ${buyersNeeded}`)
  console.log(`   • Buyers available: ${buyers.length}`)
  console.log(`   • Strategy: Sellers sell 100%, buyers rebuy the same tokens`)
  
  if (buyers.length < CLEANER_CONFIG.BUYERS_PER_BUNDLE) {
    console.log(`❌ Need at least ${CLEANER_CONFIG.BUYERS_PER_BUNDLE} buyers`)
    return
  }
  
  // Initialize Jito
  console.log('\n⏳ Connecting to Jito...')
  const jitoClient = searcherClient(CONFIG.JITO_BLOCK_ENGINE)
  
  await ensureJitoDelay()
  const tipAccounts = await jitoClient.getTipAccounts()
  if (!tipAccounts.ok) {
    console.error('❌ Failed to get tip accounts')
    return
  }
  const tipAddresses = tipAccounts.value
  console.log('✅ Jito connected')
  
  // Process bundles
  let buyerIndex = 0
  const results: { bundle: number, success: boolean }[] = []
  
  for (let i = 0; i < sellers.length; i++) {
    const seller = sellers[i]
    
    // Select buyers for this bundle
    const bundleBuyers: Keypair[] = []
    const buyersForThisBundle = Math.min(
      CLEANER_CONFIG.BUYERS_PER_BUNDLE,
      buyers.length - buyerIndex
    )
    
    // If we don't have enough buyers left, cycle back to the beginning
    if (buyersForThisBundle < CLEANER_CONFIG.BUYERS_PER_BUNDLE && buyerIndex > 0) {
      // Use remaining buyers
      for (let j = 0; j < buyers.length - buyerIndex; j++) {
        bundleBuyers.push(buyers[buyerIndex + j])
      }
      // Fill the rest from the beginning
      const needed = CLEANER_CONFIG.BUYERS_PER_BUNDLE - bundleBuyers.length
      for (let j = 0; j < needed; j++) {
        bundleBuyers.push(buyers[j])
      }
      buyerIndex = needed
    } else {
      // Normal case: use the next N buyers
      for (let j = 0; j < buyersForThisBundle; j++) {
        bundleBuyers.push(buyers[buyerIndex + j])
      }
      buyerIndex += buyersForThisBundle
    }
    
    // Process bundle
    const success = await processBundle(
      i + 1,
      seller,
      bundleBuyers,
      connection,
      jitoClient,
      tipAddresses
    )
    
    results.push({ bundle: i + 1, success })
    
    // Delay between bundles (except for the last one)
    if (i < sellers.length - 1) {
      console.log(`\n⏳ Waiting ${CLEANER_CONFIG.DELAY_BETWEEN_BUNDLES / 1000}s before next bundle...`)
      await sleep(CLEANER_CONFIG.DELAY_BETWEEN_BUNDLES)
    }
  }
  
  // Summary
  console.log(`\n${'═'.repeat(50)}`)
  console.log('📊 SUMMARY')
  console.log(`${'═'.repeat(50)}`)
  
  const successful = results.filter(r => r.success).length
  const failed = results.filter(r => !r.success).length
  
  console.log(`Total bundles: ${results.length}`)
  console.log(`Successful: ${successful} ✅`)
  console.log(`Failed: ${failed} ❌`)
  
  if (failed > 0) {
    console.log('\nFailed bundles:')
    results.filter(r => !r.success).forEach(r => {
      console.log(`  • Bundle ${r.bundle}`)
    })
  }
  
  console.log('\n✅ Process completed!')
  process.exit(successful === results.length ? 0 : 1)
}

// ═══════════════════════════════════════════════════════════════════════════
// EXECUTE
// ═══════════════════════════════════════════════════════════════════════════
main().catch(e => {
  console.error('Fatal error:', e)
  process.exit(1)
})