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
import { CONFIG, deployerKeypair } from './config'
import * as readline from 'readline';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let lastJitoCall = Date.now();

async function ensureJitoDelay() {
  const now = Date.now();
  const timeSinceLastCall = now - lastJitoCall;
  const minDelay = 1200;
  
  if (timeSinceLastCall < minDelay) {
    const waitTime = minDelay - timeSinceLastCall;
    console.log(`⏳ Rate limit cooldown: ${waitTime}ms...`);
    await sleep(waitTime);
  }
  lastJitoCall = Date.now();
}

export async function waitForEnter(message = 'Press Enter to continue...') {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise<void>((resolve) => {
    rl.question(message + '\n', () => {
      rl.close();
      resolve();
    });
  });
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
  console.log('⏳ Checking for Jito leader...')
  let attempts = 0;
  const maxAttempts = 30;
  
  while (attempts < maxAttempts) {
    try {
      await ensureJitoDelay()
      
      const leader = await jitoClient.getNextScheduledLeader()
      if (leader.ok) {
        const slotsUntilLeader = leader.value.nextLeaderSlot - leader.value.currentSlot
        
        if (attempts % 5 === 0 || slotsUntilLeader <= 5) {
          console.log(`  Slots until leader: ${slotsUntilLeader}`)
        }
        
        if (slotsUntilLeader <= 2) {
          console.log('✅ Leader slot ready!')
          return true
        }
        
        if (slotsUntilLeader < 0) {
          await sleep(1000)
          attempts++
          continue
        }
        
        if (slotsUntilLeader > 10) {
          await sleep(2000)
        } else {
          await sleep(1000)
        }
      }
    } catch (e) {
      console.log('  Leader check error, waiting...')
      await sleep(2000)
    }
    attempts++
  }
  
  console.log('⚠️ Proceeding without optimal leader slot')
  return false
}

// Build swap transaction
async function buildSwapTx(
  wallet: Keypair,
  swapAmount: BN,
  poolInfo: any,
  poolKeys: any,
  rpcData: any,
  tokenDecimals: number,
  connection: Connection,
  blockhash: string,
  isTokenBase: boolean
): Promise<VersionedTransaction | null> {
  try {
    const walletBalance = await connection.getBalance(wallet.publicKey)
    console.log(`  💱 ${wallet.publicKey.toBase58().slice(0, 8)}...: ${swapAmount.toNumber() / 1e9} SOL (balance: ${walletBalance / 1e9} SOL)`)
    
    // Create Raydium instance for this specific wallet
    const walletRaydium = await Raydium.load({
      connection,
      owner: wallet,
      disableFeatureCheck: true,
      disableLoadToken: false
    })
    
    const ata = getAssociatedTokenAddressSync(
      new PublicKey(CONFIG.TOKEN_ADDRESS),
      wallet.publicKey
    )
    const ataExists = (await connection.getAccountInfo(ata)) !== null
    
    // Calculate reserves based on token position
    const solReserve = isTokenBase ? rpcData.quoteReserve : rpcData.baseReserve
    const tokenReserve = isTokenBase ? rpcData.baseReserve : rpcData.quoteReserve
    
    // Calculate swap
    const swapResult = CurveCalculator.swap(
      swapAmount,
      solReserve,
      tokenReserve,
      rpcData.configInfo!.tradeFeeRate
    )
    
    const expectedTokens = Number(swapResult.destinationAmountSwapped) / (10 ** tokenDecimals)
    console.log(`     Expected: ~${expectedTokens.toFixed(2)} tokens`)
    console.log(`     Pool SOL: ${(Number(solReserve) / 1e9).toFixed(6)}`)
    console.log(`     Pool Tokens: ${(Number(tokenReserve) / (10 ** tokenDecimals)).toFixed(2)}`)
    
    // CRITICAL: For SOL->Token swap
    // If token is BASE (A) and SOL is QUOTE (B): we're swapping quote for base, so baseIn = false
    // If token is QUOTE (B) and SOL is BASE (A): we're swapping base for quote, so baseIn = true
    const baseIn = !isTokenBase
    
    const swapData = await walletRaydium.cpmm.swap({
      poolInfo,
      poolKeys,
      inputAmount: swapAmount,
      swapResult,
      slippage: 0.99, // 99% slippage for safety
      baseIn: baseIn,
      txVersion: TxVersion.LEGACY,
      computeBudgetConfig: {
        units: CONFIG.COMPUTE_UNITS,
        microLamports: CONFIG.PRIORITY_FEE
      }
    })
    
    if (!ataExists) {
      swapData.transaction.instructions.unshift(
        createAssociatedTokenAccountIdempotentInstruction(
          wallet.publicKey,
          ata,
          wallet.publicKey,
          new PublicKey(CONFIG.TOKEN_ADDRESS)
        )
      )
      console.log(`     ATA will be created`)
    }
    
    // Ensure fee payer is set correctly
    swapData.transaction.feePayer = wallet.publicKey
    const swapVtx = toVersionedTx(swapData.transaction, blockhash, [wallet])
    console.log(`     ✅ Ready (baseIn: ${baseIn})`)
    return swapVtx
    
  } catch (e: any) {
    console.log(`     ❌ Error: ${e.message}`)
    return null
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════
async function main() {
  console.log('🚀 Raydium V2 Bundler - Multiple Bundles')
  console.log('━'.repeat(50))
  console.log(`Pool: ${CONFIG.POOL_ID}`)
  console.log(`Deployer: ${deployerKeypair.publicKey.toBase58()}`)
  console.log(`Jito tip: ${CONFIG.JITO_TIP_AMOUNT / 1e9} SOL`)
  console.log('━'.repeat(50) + '\n')
  
  const startTime = Date.now()
  
  console.log('⏳ Initial delay (5s)...')
  await sleep(5000)
  
  const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
  
  const raydium = await Raydium.load({
    connection,
    owner: deployerKeypair,
    disableFeatureCheck: true,
    disableLoadToken: false
  })

  const jitoClient = searcherClient(CONFIG.JITO_BLOCK_ENGINE)
  
  await ensureJitoDelay()
  const tipAccounts = await jitoClient.getTipAccounts()
  if (!tipAccounts.ok) throw new Error('Failed to get tip accounts')
  const tipAddresses = tipAccounts.value

  // Get initial pool info
  const { poolInfo, poolKeys, rpcData: initialRpcData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
  const isTokenBase = poolInfo.mintA.address === CONFIG.TOKEN_ADDRESS
  
  // Check deployer balance FIRST to get tokenDecimals
  const deployerAta = getAssociatedTokenAddressSync(
    new PublicKey(CONFIG.TOKEN_ADDRESS),
    deployerKeypair.publicKey
  )
  
  let deployerTokens = 0
  let tokenDecimals = 9
  try {
    const tokenAccount = await connection.getTokenAccountBalance(deployerAta)
    deployerTokens = Number(tokenAccount.value.amount)
    tokenDecimals = tokenAccount.value.decimals
    console.log(`Deployer tokens: ${tokenAccount.value.uiAmountString}\n`)
  } catch {
    console.log(`Deployer has no token account\n`)
    return
  }
  
  console.log('📊 Pool configuration:')
  console.log(`  Pool ID: ${CONFIG.POOL_ID}`)
  console.log(`  Mint A (base): ${poolInfo.mintA.address}`)
  console.log(`  Mint B (quote): ${poolInfo.mintB.address}`)
  console.log(`  Your token: ${CONFIG.TOKEN_ADDRESS}`)
  console.log(`  Token position: ${isTokenBase ? 'BASE (A)' : 'QUOTE (B)'}`)
  console.log(`  Base reserve: ${initialRpcData.baseReserve.toString()}`)
  console.log(`  Quote reserve: ${initialRpcData.quoteReserve.toString()}`)
  
  // Verify SOL is in the pool
  const solMint = 'So11111111111111111111111111111111111111112'
  const isSolBase = poolInfo.mintA.address === solMint
  const isSolQuote = poolInfo.mintB.address === solMint
  
  if (!isSolBase && !isSolQuote) {
    console.log('❌ ERROR: Neither mint is SOL. This pool configuration is not supported.')
    return
  }
  
  // Calculate actual reserves
  const solReserve = isTokenBase ? initialRpcData.quoteReserve : initialRpcData.baseReserve
  const tokenReserve = isTokenBase ? initialRpcData.baseReserve : initialRpcData.quoteReserve
  
  console.log(`  SOL position: ${isSolBase ? 'BASE (A)' : 'QUOTE (B)'}`)
  console.log(`  SOL reserve: ${(Number(solReserve) / 1e9).toFixed(6)} SOL`)
  console.log(`  Token reserve: ${(Number(tokenReserve) / (10 ** tokenDecimals)).toFixed(2)} tokens`)
  console.log(`✅ Pool configuration verified\n`)

  // Load wallets
  let swapWallets: Keypair[] = []
  try {
    const walletKeys = JSON.parse(readFileSync('./AddLiqWallets.json', 'utf8')) as string[]
    for (const key of walletKeys) {
      const wallet = Keypair.fromSecretKey(bs58.decode(key))
      const balance = await connection.getBalance(wallet.publicKey)
      if (balance > 0.005 * 1e9) { // Increased minimum to 0.005 SOL
        console.log(`Wallet ${wallet.publicKey.toBase58().slice(0, 8)}...: ${balance / 1e9} SOL`)
        swapWallets.push(wallet)
      }
    }
  } catch {
    console.log('No AddLiqWallets.json found')
  }
  console.log(`Total wallets: ${swapWallets.length}\n`)

  if (swapWallets.length === 0) {
    console.log('❌ No wallets available')
    return
  }

  // Track bundle results
  const bundleResults = new Map<string, boolean>()
  let resultListener: any = null

  try {
    // Set up result listener
    await ensureJitoDelay()
    resultListener = jitoClient.onBundleResult(
      (result: any) => {
        const status = result.accepted ? '✅ ACCEPTED' : '❌ REJECTED'
        console.log(`\n📩 Bundle result: ${result.bundleId.slice(0, 8)}... ${status}`)
        bundleResults.set(result.bundleId, result.accepted)
        if (!result.accepted && result.rejected) {
          console.log(`  Rejection reason: ${JSON.stringify(result.rejected)}`)
        }
      },
      (error: any) => console.error('Bundle error:', error)
    )

    // // ═══════════════════════════════════════════════════════════════════════════
    // // BUNDLE 1: LIQUIDITY + 3 SWAPS + TIP
    // // ═══════════════════════════════════════════════════════════════════════════
    console.log('📦 BUNDLE 1: LIQUIDITY + SWAPS')
    
    const bundle1Txs: VersionedTransaction[] = []
    let walletIndex = 0
    
    const { blockhash: blockhash1 } = await connection.getLatestBlockhash('confirmed')
    console.log(`Blockhash: ${blockhash1.slice(0, 8)}...\n`)

    // 1. Build liquidity transaction
    if (deployerTokens > 1000) {
      try {
        console.log('Building liquidity transaction...')
        
        // Get fresh pool data for accurate calculations
        const { rpcData: freshRpcData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)

        const inputAmount = new BN(deployerTokens).sub(new BN(1000))
        const adjustedTokensUI = (inputAmount.toNumber() / Math.pow(10, tokenDecimals)).toString()
        
        console.log(`🔍 Adding liquidity:`)
        console.log(`   • Token position: ${isTokenBase ? 'BASE (A)' : 'QUOTE (B)'}`)
        console.log(`   • SOL position: ${isSolBase ? 'BASE (A)' : 'QUOTE (B)'}`)
        console.log(`   • Adding: ${adjustedTokensUI} tokens`)
        
        // CRITICAL: baseIn determines which token we're providing
        // If we're adding tokens and token is BASE, baseIn = true
        // If we're adding tokens and token is QUOTE, baseIn = false
        const baseIn = isTokenBase
        
        console.log(`   • baseIn: ${baseIn} (adding ${baseIn ? 'BASE' : 'QUOTE'} token)`)
        
        // Calculate required SOL based on current pool ratio
        const freshSolReserve = isTokenBase ? freshRpcData.quoteReserve : freshRpcData.baseReserve
        const freshTokenReserve = isTokenBase ? freshRpcData.baseReserve : freshRpcData.quoteReserve
        const requiredSol = inputAmount.mul(freshSolReserve).div(freshTokenReserve)
        
        console.log(`   • Estimated SOL needed: ${requiredSol.toNumber() / 1e9} SOL`)
        
        const deployerSolBalance = await connection.getBalance(deployerKeypair.publicKey)
        console.log(`   • Deployer SOL balance: ${deployerSolBalance / 1e9} SOL`)
        
        if (deployerSolBalance < requiredSol.toNumber() + 0.01 * 1e9) {
          console.log(`❌ ERROR: Insufficient SOL balance. Need ~${(requiredSol.toNumber() + 0.01 * 1e9) / 1e9} SOL`)
          return
        }
        
        const addLiqData = await raydium.cpmm.addLiquidity({
          poolInfo,
          poolKeys,
          inputAmount: inputAmount,
          baseIn: baseIn,
          slippage: new Percent(1, 1000), // 0.1% 
          txVersion: TxVersion.LEGACY,
          computeBudgetConfig: {
            units: CONFIG.COMPUTE_UNITS,
            microLamports: CONFIG.PRIORITY_FEE
          }
        })

        const liqTx = toVersionedTx(addLiqData.transaction, blockhash1, [deployerKeypair])
        
        // Detailed simulation
        console.log('   • Simulating liquidity transaction...')
        const sim = await connection.simulateTransaction(liqTx, {
          commitment: 'confirmed',
          sigVerify: false
        })
        
        if (sim.value.err) {
          console.log(`\n❌ Liquidity simulation failed: ${JSON.stringify(sim.value.err)}`)
          console.log('Transaction logs:')
          if (sim.value.logs) {
            sim.value.logs.forEach((log, idx) => {
              if (log.includes('Program log:') || log.includes('Error')) {
                console.log(`  ${idx}: ${log}`)
              }
            })
          }
          console.log('\nPossible issues:')
          console.log('  - Insufficient SOL balance')
          console.log('  - Pool reserves changed significantly')
          console.log('  - Slippage too low')
          return
        }
        
        console.log('✅ Liquidity tx ready (simulation passed)')
        bundle1Txs.push(liqTx)
        
      } catch (e: any) {
        console.log(`⚠️ Liquidity error: ${e.message}`)
        console.log(`Stack: ${e.stack}`)
        return
      }
    }

    // 2. Add up to 3 swaps to bundle 1
    console.log('\nBuilding swaps for bundle 1...')
    const swapsForBundle1 = Math.min(3, swapWallets.length)
    const { rpcData: swapRpcData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
    
    for (let i = 0; i < swapsForBundle1; i++) {
      const wallet = swapWallets[walletIndex]
      const balance = await connection.getBalance(wallet.publicKey)
      
      // Calculate rent exempt minimum
      const rentExempt = await connection.getMinimumBalanceForRentExemption(165) // ATA size
      
      // Keep more SOL for: rent + ATA creation + fees + safety
      const keepAmount = Math.max(rentExempt + 0.002 * 1e9, 0.005 * 1e9) // At least 0.005 SOL
      const maxSwap = balance - keepAmount
      
      if (maxSwap > 0.001 * 1e9) {
        const swapAmount = new BN(maxSwap)
        
        const swapTx = await buildSwapTx(
          wallet,
          swapAmount,
          poolInfo,
          poolKeys,
          swapRpcData,
          tokenDecimals,
          connection,
          blockhash1,
          isTokenBase
        )
        
        if (swapTx) {
          bundle1Txs.push(swapTx)
        }
      } else {
        console.log(`  ⚠️  ${wallet.publicKey.toBase58().slice(0, 8)}... insufficient balance (${balance / 1e9} SOL)`)
      }
      
      walletIndex++
      await sleep(100)
    }

    // 3. Add tip (deployer pays for bundle 1)
    const tipTx1 = new VersionedTransaction(
      new TransactionMessage({
        payerKey: deployerKeypair.publicKey,
        recentBlockhash: blockhash1,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CONFIG.PRIORITY_FEE }),
          SystemProgram.transfer({
            fromPubkey: deployerKeypair.publicKey,
            toPubkey: new PublicKey(tipAddresses[Math.floor(Math.random() * tipAddresses.length)]),
            lamports: CONFIG.JITO_TIP_AMOUNT
          })
        ]
      }).compileToLegacyMessage()
    )
    tipTx1.sign([deployerKeypair])
    bundle1Txs.push(tipTx1)

    console.log(`\nBundle 1: ${bundle1Txs.length} transactions`)
    console.log(`  - 1 liquidity add`)
    console.log(`  - ${bundle1Txs.length - 2} swaps`)
    console.log(`  - 1 tip`)
    
    await waitForEnter('Ready to send bundle 1. Press Enter to continue');

    // Wait for leader and send bundle 1
    await waitForJitoLeader(jitoClient)
    await ensureJitoDelay()
    
    console.log(`📤 Sending bundle 1...`)
    const bundle1 = new Bundle(bundle1Txs, bundle1Txs.length)
    
    let sent = false
    for (let retry = 0; retry < 3 && !sent; retry++) {
      try {
        if (retry > 0) {
          console.log(`  Retry ${retry}/3...`)
          await sleep(2000 * retry)
          await ensureJitoDelay()
        }
        
        const result1 = await jitoClient.sendBundle(bundle1)
        if (result1.ok) {
          console.log(`✅ Bundle 1 sent: ${result1.value}`)
          sent = true
        } else {
          console.error('❌ Bundle 1 failed:', result1.error)
          if (result1.error?.toString().includes('Rate limit')) {
            console.log('  Rate limited, waiting...')
            await sleep(5000)
          }
        }
      } catch (e: any) {
        console.error(`❌ Bundle 1 exception:`, e.message)
      }
    }

    if (!sent) {
      console.log('⚠️ Could not send bundle 1 after retries')
      return
    }

    // Wait for liquidity to settle
    console.log('⏳ Waiting for liquidity to settle (5s)...')
    await sleep(5000)

    // ═══════════════════════════════════════════════════════════════════════════
    // BUNDLES 2+: 4 SWAPS + TIP
    // ═══════════════════════════════════════════════════════════════════════════
    let bundleNum = 2
    const SWAPS_PER_BUNDLE = 4

    while (walletIndex < swapWallets.length) {
      console.log(`\n📦 BUNDLE ${bundleNum}: SWAPS`)
      
      const bundleTxs: VersionedTransaction[] = []
      const batchWallets: Keypair[] = []
      
      // Get fresh blockhash
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed')
      console.log(`Blockhash: ${blockhash.slice(0, 8)}...`)
      
      // Get fresh pool data
      const { rpcData: freshData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
      const currentSolInPool = Number(isTokenBase ? freshData.quoteReserve : freshData.baseReserve) / 1e9
      const currentTokensInPool = Number(isTokenBase ? freshData.baseReserve : freshData.quoteReserve) / (10 ** tokenDecimals)
      
      console.log(`Current pool state:`)
      console.log(`  SOL: ${currentSolInPool.toFixed(6)}`)
      console.log(`  Tokens: ${currentTokensInPool.toFixed(2)}`)
      
      // Check if pool has enough liquidity
      if (currentSolInPool < 0.01) {
        console.log('⚠️ WARNING: Pool has very low SOL liquidity!')
      }
      
      // Build swaps for this bundle
      const swapsInThisBundle = Math.min(SWAPS_PER_BUNDLE, swapWallets.length - walletIndex)
      
      for (let i = 0; i < swapsInThisBundle; i++) {
        const wallet = swapWallets[walletIndex]
        const balance = await connection.getBalance(wallet.publicKey)
        
        // Calculate rent exempt minimum
        const rentExempt = await connection.getMinimumBalanceForRentExemption(165) // ATA size
        
        // Keep SOL for: rent + ATA creation + tip (if first wallet) + safety
        const isFirstWallet = i === 0
        const keepAmount = Math.max(
          rentExempt + 0.002 * 1e9 + (isFirstWallet ? CONFIG.JITO_TIP_AMOUNT : 0),
          0.005 * 1e9 + (isFirstWallet ? CONFIG.JITO_TIP_AMOUNT : 0)
        )
        const maxSwap = balance - keepAmount
        
        if (maxSwap > 0.001 * 1e9) {
          const swapAmount = new BN(maxSwap)
          
          const swapTx = await buildSwapTx(
            wallet,
            swapAmount,
            poolInfo,
            poolKeys,
            freshData,
            tokenDecimals,
            connection,
            blockhash,
            isTokenBase
          )
          
          if (swapTx) {
            bundleTxs.push(swapTx)
            batchWallets.push(wallet)
          }
        } else {
          console.log(`  ⚠️  ${wallet.publicKey.toBase58().slice(0, 8)}... insufficient balance (${balance / 1e9} SOL)`)
        }
        
        walletIndex++
        await sleep(100)
        if (walletIndex >= swapWallets.length) break
      }
      
      if (bundleTxs.length === 0) {
        console.log('No valid swaps, skipping...')
        continue
      }
      
      // Add tip (first wallet in batch pays)
      const tipper = batchWallets[0]
      const tipTx = new VersionedTransaction(
        new TransactionMessage({
          payerKey: tipper.publicKey,
          recentBlockhash: blockhash,
          instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CONFIG.PRIORITY_FEE }),
            SystemProgram.transfer({
              fromPubkey: tipper.publicKey,
              toPubkey: new PublicKey(tipAddresses[Math.floor(Math.random() * tipAddresses.length)]),
              lamports: CONFIG.JITO_TIP_AMOUNT
            })
          ]
        }).compileToLegacyMessage()
      )
      tipTx.sign([tipper])
      bundleTxs.push(tipTx)
      
      console.log(`Bundle ${bundleNum}: ${bundleTxs.length} transactions (${bundleTxs.length - 1} swaps + 1 tip)`)
      
      // Wait for leader
      await waitForJitoLeader(jitoClient)
      
      // Check blockhash validity
      const currentHeight = await connection.getBlockHeight()
      if (currentHeight > lastValidBlockHeight - 50) {
        console.log('❌ Blockhash expired, skipping bundle')
        continue
      }
      
      // Send bundle
      await ensureJitoDelay()
      console.log(`📤 Sending bundle ${bundleNum}...`)
      const bundle = new Bundle(bundleTxs, bundleTxs.length)
      
      try {
        const result = await jitoClient.sendBundle(bundle)
        if (result.ok) {
          console.log(`✅ Bundle ${bundleNum} sent: ${result.value}`)
        } else {
          console.error(`❌ Bundle ${bundleNum} failed:`, result.error)
          if (result.error?.toString().includes('Rate limit')) {
            console.log('  Rate limited, waiting...')
            await sleep(5000)
          }
        }
      } catch (e: any) {
        console.error(`❌ Bundle ${bundleNum} exception:`, e.message)
      }
      
      bundleNum++
      
      // Wait between bundles
      if (walletIndex < swapWallets.length) {
        console.log('⏳ Waiting before next bundle...')
        await sleep(1100)
      }
    }
    
    console.log('\n✅ All bundles sent!')
    console.log('⏳ Waiting for results (20s)...')
    
    await sleep(20000)
    
    // Final summary
    console.log('\n📊 SUMMARY:')
    console.log(`  Total bundles: ${bundleNum - 1}`)
    console.log(`  Bundle results received: ${bundleResults.size}`)
    console.log(`  Accepted: ${Array.from(bundleResults.values()).filter(v => v).length}`)
    console.log(`  Rejected: ${Array.from(bundleResults.values()).filter(v => !v).length}`)
    
    // Get final pool state
    try {
      const { rpcData: finalData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
      const finalSolReserve = isTokenBase ? finalData.quoteReserve : finalData.baseReserve
      const finalTokenReserve = isTokenBase ? finalData.baseReserve : finalData.quoteReserve
      
      console.log('\n📈 Final pool state:')
      console.log(`  SOL Reserve: ${(Number(finalSolReserve) / 1e9).toFixed(6)}`)
      console.log(`  Token Reserve: ${(Number(finalTokenReserve) / (10 ** tokenDecimals)).toFixed(2)}`)
      
      const finalPrice = Number(finalTokenReserve) / Number(finalSolReserve) * (10 ** (9 - tokenDecimals))
      console.log(`  Final price: 1 SOL = ${finalPrice.toFixed(6)} tokens`)
    } catch (e) {
      console.log('\n⚠️  Could not fetch final pool state')
    }
    
  } finally {
    if (resultListener) {
      resultListener()
    }
    console.log(`\n⏱️  Total time: ${((Date.now() - startTime) / 1000).toFixed(1)}s`)
    process.exit(0)
  }
}

main().catch(e => {
  console.error('Fatal error:', e)
  process.exit(1)
})