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
  
  // ═══════════════════════════════════════════════════════════════════════════
  // CONFIGURATION
  // ═══════════════════════════════════════════════════════════════════════════
  const MONITOR_CONFIG = {
    MIN_SOL_REQUIRED: 24,      // Mínimo SOL requerido para añadir liquidez
    MAX_SOL_REQUIRED: 25,      // Máximo SOL requerido para añadir liquidez
    CHECK_INTERVAL_MS: 1000,   // Intervalo de chequeo en ms (1 segundo)
    MAX_CHECKS: 3600,          // Máximo de chequeos (1 hora con intervalos de 1s)
    MAX_BUNDLE_RETRIES: 5,     // Máximo de reintentos para enviar el bundle
    RETRY_DELAY_MS: 5000,      // Delay entre reintentos (5 segundos)
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // UTILS
  // ═══════════════════════════════════════════════════════════════════════════
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
  
  // Rate limiting para Jito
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
    console.log('⏳ Waiting for Jito leader slot...')
    let attempts = 0
    const maxAttempts = 30
    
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
  
  // ═══════════════════════════════════════════════════════════════════════════
  // POOL MONITOR
  // ═══════════════════════════════════════════════════════════════════════════
  async function checkPoolRatio(
    raydium: Raydium,
    connection: Connection
  ): Promise<{
    isInRange: boolean,
    requiredSol: number,
    currentRatio: number,
    deployerTokens: number,
    tokenDecimals: number,
    poolInfo: any,
    poolKeys: any,
    rpcData: any,
    isTokenBase: boolean
  } | null> {
    
    try {
      // Get pool info with retry logic
      let poolData
      let retries = 0
      while (retries < 3) {
        try {
          poolData = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
          break
        } catch (e) {
          retries++
          if (retries >= 3) throw e
          console.log(`  ⚠️ RPC error, retry ${retries}/3...`)
          await sleep(1000 * retries)
        }
      }
      
      if (!poolData) return null
      
      const { poolInfo, poolKeys, rpcData } = poolData
      const isTokenBase = poolInfo.mintA.address === CONFIG.TOKEN_ADDRESS
      
      // Check deployer token balance
      const deployerAta = getAssociatedTokenAddressSync(
        new PublicKey(CONFIG.TOKEN_ADDRESS),
        deployerKeypair.publicKey
      )
      
      let deployerTokens = 0
      let tokenDecimals = 9
      
      const tokenAccount = await connection.getTokenAccountBalance(deployerAta)
      deployerTokens = Number(tokenAccount.value.amount)
      tokenDecimals = tokenAccount.value.decimals
      
      if (deployerTokens === 0) {
        throw new Error('No tokens in deployer wallet')
      }
      
      // Calculate reserves and ratio
      const solReserve = isTokenBase ? rpcData.quoteReserve : rpcData.baseReserve
      const tokenReserve = isTokenBase ? rpcData.baseReserve : rpcData.quoteReserve
      
      const solReserveUI = Number(solReserve) / 1e9
      const tokenReserveUI = Number(tokenReserve) / (10 ** tokenDecimals)
      
      // Ratio: SOL per TOKEN
      const currentRatio = solReserveUI / tokenReserveUI
      
      // Calculate required SOL for 100% of tokens (minus 1000 raw units)
      const deployerTokensForLiq = deployerTokens - 1000
      const deployerTokensUI = deployerTokensForLiq / (10 ** tokenDecimals)
      const requiredSol = deployerTokensUI * currentRatio
      
      // Check if in range
      const isInRange = requiredSol >= MONITOR_CONFIG.MIN_SOL_REQUIRED && 
                        requiredSol <= MONITOR_CONFIG.MAX_SOL_REQUIRED
      
      return {
        isInRange,
        requiredSol,
        currentRatio,
        deployerTokens,
        tokenDecimals,
        poolInfo,
        poolKeys,
        rpcData,
        isTokenBase
      }
    } catch (e: any) {
      console.log(`  ⚠️ Check error: ${e.message}`)
      return null
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // BUILD SWAP TRANSACTION
  // ═══════════════════════════════════════════════════════════════════════════
  async function buildSwapTx(
    wallet: Keypair,
    poolInfo: any,
    poolKeys: any,
    rpcData: any,
    tokenDecimals: number,
    connection: Connection,
    blockhash: string,
    isTokenBase: boolean,
    tipperWallet: boolean = false
  ): Promise<VersionedTransaction | null> {
    try {
      const walletBalance = await connection.getBalance(wallet.publicKey)
      
      // Calculate how much SOL to swap
      const rentExempt = await connection.getMinimumBalanceForRentExemption(165)
      
      // If this is the tipper wallet, keep extra for Jito tip
      const keepAmount = tipperWallet 
        ? Math.max(rentExempt + 0.002 * 1e9 + CONFIG.JITO_TIP_AMOUNT, 0.015 * 1e9)
        : Math.max(rentExempt + 0.002 * 1e9, 0.005 * 1e9)
      
      const maxSwap = walletBalance - keepAmount
      
      if (maxSwap < 0.001 * 1e9) {
        console.log(`  ⚠️ ${wallet.publicKey.toBase58().slice(0, 8)}... insufficient balance (${walletBalance / 1e9} SOL)`)
        return null
      }
      
      const swapAmount = new BN(maxSwap)
      console.log(`  💱 ${wallet.publicKey.toBase58().slice(0, 8)}...: ${swapAmount.toNumber() / 1e9} SOL`)
      
      // Create Raydium instance for this wallet
      const walletRaydium = await Raydium.load({
        connection,
        owner: wallet,
        disableFeatureCheck: true,
        disableLoadToken: false
      })
      
      // Check/Create ATA
      const ata = getAssociatedTokenAddressSync(
        new PublicKey(CONFIG.TOKEN_ADDRESS),
        wallet.publicKey
      )
      const ataInfo = await connection.getAccountInfo(ata)
      const ataExists = ataInfo !== null
      
      if (!ataExists) {
        console.log(`     📝 ATA will be created`)
      }
      
      // Calculate reserves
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
      
      // Build swap transaction
      const baseIn = !isTokenBase // SOL to Token swap
      console.log(`     baseIn: ${baseIn} (swapping ${baseIn ? 'BASE' : 'QUOTE'} for ${!baseIn ? 'BASE' : 'QUOTE'})`)
      
      const swapData = await walletRaydium.cpmm.swap({
        poolInfo,
        poolKeys,
        inputAmount: swapAmount,
        swapResult,
        slippage: 0.99, // 99% slippage para asegurar
        baseIn: baseIn,
        txVersion: TxVersion.LEGACY,
        computeBudgetConfig: {
          units: CONFIG.COMPUTE_UNITS,
          microLamports: CONFIG.PRIORITY_FEE
        }
      })
      
      // Add ATA creation if needed
      if (!ataExists) {
        swapData.transaction.instructions.unshift(
          createAssociatedTokenAccountIdempotentInstruction(
            wallet.publicKey,
            ata,
            wallet.publicKey,
            new PublicKey(CONFIG.TOKEN_ADDRESS)
          )
        )
      }
      
      swapData.transaction.feePayer = wallet.publicKey
      const swapVtx = toVersionedTx(swapData.transaction, blockhash, [wallet])
      
      // Simulate transaction
      console.log(`     🔍 Simulating swap...`)
      const sim = await connection.simulateTransaction(swapVtx, {
        commitment: 'confirmed',
        sigVerify: false
      })
      
      if (sim.value.err) {
        console.log(`     ❌ Simulation failed: ${JSON.stringify(sim.value.err)}`)
        return null
      }
      
      console.log(`     ✅ Ready (simulation passed)`)
      return swapVtx
      
    } catch (e: any) {
      console.log(`     ❌ Error: ${e.message}`)
      return null
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // BUILD AND SEND BUNDLE
  // ═══════════════════════════════════════════════════════════════════════════
  async function buildAndSendBundle(
    raydium: Raydium,
    connection: Connection,
    jitoClient: any,
    tipAddresses: string[],
    swapWallets: Keypair[],
    poolStatus: any
  ): Promise<boolean> {
    
    console.log('\n📦 Building bundle with liquidity + 3 swaps...\n')
    
    const bundleTxs: VersionedTransaction[] = []
    
    // Get fresh blockhash
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed')
    console.log(`Blockhash: ${blockhash.slice(0, 8)}...`)
    console.log(`Valid until block: ${lastValidBlockHeight}\n`)
    
    // Get fresh pool data
    const { poolInfo, poolKeys, rpcData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
    const isTokenBase = poolStatus.isTokenBase
    const tokenDecimals = poolStatus.tokenDecimals
    const deployerTokens = poolStatus.deployerTokens
    
    // 1. BUILD LIQUIDITY TRANSACTION
    try {
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
      console.log('🔧 [TX 1/5] Building liquidity transaction...')
      
      const inputAmount = new BN(deployerTokens).sub(new BN(1000))
      const adjustedTokensUI = (inputAmount.toNumber() / Math.pow(10, tokenDecimals)).toString()
      
      console.log(`   • Adding: ${adjustedTokensUI} tokens`)
      console.log(`   • Token position: ${isTokenBase ? 'BASE (A)' : 'QUOTE (B)'}`)
      console.log(`   • SOL position: ${isTokenBase ? 'QUOTE (B)' : 'BASE (A)'}`)
      
      const baseIn = isTokenBase
      console.log(`   • baseIn: ${baseIn} (adding ${baseIn ? 'BASE' : 'QUOTE'} tokens)`)
      
      // Calculate required SOL
      const solReserve = isTokenBase ? rpcData.quoteReserve : rpcData.baseReserve
      const tokenReserve = isTokenBase ? rpcData.baseReserve : rpcData.quoteReserve
      const requiredSol = inputAmount.mul(solReserve).div(tokenReserve)
      
      console.log(`   • Estimated SOL needed: ${requiredSol.toNumber() / 1e9} SOL`)
      
      const deployerSolBalance = await connection.getBalance(deployerKeypair.publicKey)
      console.log(`   • Deployer SOL balance: ${deployerSolBalance / 1e9} SOL`)
      
      if (deployerSolBalance < requiredSol.toNumber() + 0.02 * 1e9) {
        console.log(`❌ Insufficient SOL balance for liquidity`)
        return false
      }
      
      const addLiqData = await raydium.cpmm.addLiquidity({
        poolInfo,
        poolKeys,
        inputAmount: inputAmount,
        baseIn: baseIn,
        slippage: new Percent(10, 100), // 10% slippage
        txVersion: TxVersion.LEGACY,
        computeBudgetConfig: {
          units: CONFIG.COMPUTE_UNITS,
          microLamports: CONFIG.PRIORITY_FEE
        }
      })
      
      const liqTx = toVersionedTx(addLiqData.transaction, blockhash, [deployerKeypair])
      
      // Simulate liquidity transaction
      console.log(`   • 🔍 Simulating liquidity transaction...`)
      const sim = await connection.simulateTransaction(liqTx, {
        commitment: 'confirmed',
        sigVerify: false
      })
      
      if (sim.value.err) {
        console.log(`   ❌ Liquidity simulation failed: ${JSON.stringify(sim.value.err)}`)
        if (sim.value.logs) {
          console.log('   Transaction logs:')
          sim.value.logs.forEach((log, idx) => {
            if (log.includes('Program log:') || log.includes('Error')) {
              console.log(`     ${idx}: ${log}`)
            }
          })
        }
        return false
      }
      
      console.log('   ✅ Liquidity tx ready (simulation passed)\n')
      bundleTxs.push(liqTx)
      
    } catch (e: any) {
      console.log(`❌ Liquidity error: ${e.message}`)
      return false
    }
    
    // 2. BUILD SWAP TRANSACTIONS
    for (let i = 0; i < swapWallets.length; i++) {
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
      console.log(`🔧 [TX ${i + 2}/5] Building swap for wallet ${i + 1}...`)
      
      const wallet = swapWallets[i]
      const isFirstWallet = i === 0 // First wallet will pay Jito tip
      
      const swapTx = await buildSwapTx(
        wallet,
        poolInfo,
        poolKeys,
        rpcData,
        tokenDecimals,
        connection,
        blockhash,
        isTokenBase,
        isFirstWallet
      )
      
      if (swapTx) {
        bundleTxs.push(swapTx)
      } else {
        console.log(`   ⚠️ Skipping wallet ${i + 1}`)
      }
      
      await sleep(100) // Small delay between building txs
    }
    
    console.log('')
    
    if (bundleTxs.length < 2) {
      console.log('❌ Not enough valid transactions for bundle')
      return false
    }
    
    // 3. ADD JITO TIP (first swap wallet pays)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log(`🔧 [TX 5/5] Adding Jito tip...`)
    
    const tipper = swapWallets[0] // First swap wallet pays the tip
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
    console.log(`   ✅ Tip ready (${CONFIG.JITO_TIP_AMOUNT / 1e9} SOL from ${tipper.publicKey.toBase58().slice(0, 8)}...)\n`)
    
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log(`📦 Bundle summary:`)
    console.log(`   • 1 liquidity transaction`)
    console.log(`   • ${bundleTxs.length - 2} swap transactions`)
    console.log(`   • 1 tip transaction`)
    console.log(`   • Total: ${bundleTxs.length} transactions`)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n')
    
    // Wait for Jito leader
    await waitForJitoLeader(jitoClient)
    
    // Check if blockhash is still valid
    const currentHeight = await connection.getBlockHeight()
    if (currentHeight > lastValidBlockHeight - 50) {
      console.log('❌ Blockhash expired, need to rebuild')
      return false
    }
    
    // Send bundle with retries
    let bundleId: string | null = null
    let bundleAccepted = false
    
    // Set up result listener
    await ensureJitoDelay()
    const resultListener = jitoClient.onBundleResult(
      (result: any) => {
        if (result.bundleId === bundleId) {
          bundleAccepted = result.accepted
          const status = result.accepted ? '✅ ACCEPTED' : '❌ REJECTED'
          console.log(`\n📩 Bundle result: ${status}`)
          if (!result.accepted && result.rejected) {
            console.log(`   Rejection reason: ${JSON.stringify(result.rejected)}`)
          }
        }
      },
      (error: any) => console.error('Bundle error:', error)
    )
    
    try {
      console.log('📤 Sending bundle to Jito...')
      await ensureJitoDelay()
      
      const bundle = new Bundle(bundleTxs, bundleTxs.length)
      
      let sent = false
      for (let retry = 0; retry < 3 && !sent; retry++) {
        try {
          if (retry > 0) {
            console.log(`   Retry ${retry}/3...`)
            await sleep(2000 * retry)
            await ensureJitoDelay()
          }
          
          const result = await jitoClient.sendBundle(bundle)
          if (result.ok) {
            bundleId = result.value
            console.log(`✅ Bundle sent: ${bundleId}`)
            sent = true
          } else {
            console.error(`❌ Bundle send failed:`, result.error)
            if (result.error?.toString().includes('Rate limit')) {
              console.log('   Rate limited, waiting...')
              await sleep(5000)
            }
          }
        } catch (e: any) {
          console.error(`   Exception:`, e.message)
        }
      }
      
      if (!sent) {
        console.log('⚠️ Could not send bundle after retries')
        return false
      }
      
      // Wait for result
      console.log('\n⏳ Waiting for bundle confirmation (20s)...')
      await sleep(20000)
      
      // Check final pool state if bundle was accepted
      if (bundleAccepted) {
        try {
          const { rpcData: finalData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
          const finalSolReserve = isTokenBase ? finalData.quoteReserve : finalData.baseReserve
          const finalTokenReserve = isTokenBase ? finalData.baseReserve : finalData.quoteReserve
          
          console.log('\n📈 Final pool state:')
          console.log(`   SOL Reserve: ${(Number(finalSolReserve) / 1e9).toFixed(6)}`)
          console.log(`   Token Reserve: ${(Number(finalTokenReserve) / (10 ** tokenDecimals)).toFixed(2)}`)
          
          const finalPrice = Number(finalTokenReserve) / Number(finalSolReserve) * (10 ** (9 - tokenDecimals))
          console.log(`   Price: 1 SOL = ${finalPrice.toFixed(6)} tokens`)
        } catch (e) {
          console.log('\n⚠️ Could not fetch final pool state')
        }
      }
      
      return bundleAccepted
      
    } catch (e: any) {
      console.error('❌ Bundle exception:', e.message)
      return false
    } finally {
      if (resultListener) {
        resultListener()
      }
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // MAIN FUNCTION
  // ═══════════════════════════════════════════════════════════════════════════
  async function main() {
    console.log('🚀 Raydium V2 Pool Monitor & Auto-Bundler')
    console.log('━'.repeat(50))
    console.log(`Pool: ${CONFIG.POOL_ID}`)
    console.log(`Token: ${CONFIG.TOKEN_ADDRESS}`)
    console.log(`Deployer: ${deployerKeypair.publicKey.toBase58()}`)
    console.log(`\n📊 Target Range: ${MONITOR_CONFIG.MIN_SOL_REQUIRED} - ${MONITOR_CONFIG.MAX_SOL_REQUIRED} SOL`)
    console.log(`Check interval: ${MONITOR_CONFIG.CHECK_INTERVAL_MS}ms`)
    console.log(`Max bundle retries: ${MONITOR_CONFIG.MAX_BUNDLE_RETRIES}`)
    console.log('━'.repeat(50) + '\n')
    
    const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
    
    // Initialize Raydium
    console.log('⏳ Initializing Raydium...')
    const raydium = await Raydium.load({
      connection,
      owner: deployerKeypair,
      disableFeatureCheck: true,
      disableLoadToken: false
    })
    console.log('✅ Raydium initialized\n')
    
    // Initialize Jito
    console.log('⏳ Connecting to Jito...')
    const jitoClient = searcherClient(CONFIG.JITO_BLOCK_ENGINE)
    await ensureJitoDelay()
    const tipAccounts = await jitoClient.getTipAccounts()
    if (!tipAccounts.ok) throw new Error('Failed to get tip accounts')
    const tipAddresses = tipAccounts.value
    console.log('✅ Jito connected\n')
    
    // Load swap wallets (should be exactly 3)
    let swapWallets: Keypair[] = []
    console.log('📂 Loading wallets...')
    try {
      const walletKeys = JSON.parse(readFileSync('./wallets.json', 'utf8')) as string[]
      
      if (walletKeys.length !== 3) {
        console.log(`⚠️ WARNING: wallets.json has ${walletKeys.length} wallets, expected 3`)
      }
      
      for (let i = 0; i < Math.min(3, walletKeys.length); i++) {
        const wallet = Keypair.fromSecretKey(bs58.decode(walletKeys[i]))
        const balance = await connection.getBalance(wallet.publicKey)
        
        // First wallet needs extra for Jito tip
        const minBalance = i === 0 ? (0.01 * 1e9 + CONFIG.JITO_TIP_AMOUNT) : (0.01 * 1e9)
        
        if (balance >= minBalance) {
          console.log(`   ✅ Wallet ${i + 1}: ${wallet.publicKey.toBase58().slice(0, 8)}... (${balance / 1e9} SOL)`)
          swapWallets.push(wallet)
        } else {
          console.log(`   ❌ Wallet ${i + 1}: ${wallet.publicKey.toBase58().slice(0, 8)}... insufficient (${balance / 1e9} SOL, need ${minBalance / 1e9})`)
        }
        
        await sleep(100) // Avoid RPC exhaustion
      }
    } catch (e: any) {
      console.log('❌ Error loading wallets.json:', e.message)
      return
    }
    
    if (swapWallets.length === 0) {
      console.log('❌ No wallets with sufficient balance available')
      return
    }
    
    console.log(`\n✅ ${swapWallets.length} wallets ready\n`)
    
    // Verify deployer has tokens
    const deployerAta = getAssociatedTokenAddressSync(
      new PublicKey(CONFIG.TOKEN_ADDRESS),
      deployerKeypair.publicKey
    )
    
    try {
      const tokenAccount = await connection.getTokenAccountBalance(deployerAta)
      console.log(`📊 Deployer tokens: ${tokenAccount.value.uiAmountString}`)
    } catch {
      console.log('❌ Deployer has no token account')
      return
    }
    
    console.log('\n👀 Starting pool monitoring...\n')
    
    // ═══════════════════════════════════════════════════════════════════════════
    // MAIN LOOP WITH RETRIES
    // ═══════════════════════════════════════════════════════════════════════════
    let bundleRetries = 0
    let successfulBundle = false
    
    while (!successfulBundle && bundleRetries < MONITOR_CONFIG.MAX_BUNDLE_RETRIES) {
      if (bundleRetries > 0) {
        console.log(`\n🔄 Bundle retry ${bundleRetries}/${MONITOR_CONFIG.MAX_BUNDLE_RETRIES}`)
        console.log(`⏳ Waiting ${MONITOR_CONFIG.RETRY_DELAY_MS / 1000}s before retry...\n`)
        await sleep(MONITOR_CONFIG.RETRY_DELAY_MS)
      }
      
      // Monitoring loop
      let checks = 0
      let poolStatus: any = null
      let foundInRange = false
      
      while (checks < MONITOR_CONFIG.MAX_CHECKS && !foundInRange) {
        poolStatus = await checkPoolRatio(raydium, connection)
        
        if (poolStatus) {
          // Show status every 10 checks or when close to range
          const closeToRange = Math.abs(poolStatus.requiredSol - MONITOR_CONFIG.MIN_SOL_REQUIRED) < 1 ||
                             Math.abs(poolStatus.requiredSol - MONITOR_CONFIG.MAX_SOL_REQUIRED) < 1
          
          if (checks % 10 === 0 || closeToRange) {
            const inRangeIndicator = poolStatus.isInRange ? ' ✅' : ''
            console.log(`[Check #${checks}] Required SOL: ${poolStatus.requiredSol.toFixed(4)} | Ratio: 1 TOKEN = ${poolStatus.currentRatio.toFixed(9)} SOL${inRangeIndicator}`)
          }
          
          // Check if in range
          if (poolStatus.isInRange) {
            console.log('\n' + '🎯'.repeat(25))
            console.log('✅ POOL RATIO IN TARGET RANGE!')
            console.log(`Required SOL: ${poolStatus.requiredSol.toFixed(4)} SOL`)
            console.log(`Current ratio: 1 TOKEN = ${poolStatus.currentRatio.toFixed(9)} SOL`)
            console.log('🎯'.repeat(25))
            foundInRange = true
            break
          }
        }
        
        checks++
        await sleep(MONITOR_CONFIG.CHECK_INTERVAL_MS)
      }
      
      if (!foundInRange) {
        console.log('\n❌ Maximum checks reached without finding target ratio')
        return
      }
      
      // Try to build and send bundle
      successfulBundle = await buildAndSendBundle(
        raydium,
        connection,
        jitoClient,
        tipAddresses,
        swapWallets,
        poolStatus
      )
      
      if (!successfulBundle) {
        bundleRetries++
        if (bundleRetries < MONITOR_CONFIG.MAX_BUNDLE_RETRIES) {
          console.log('\n⚠️ Bundle failed, will retry monitoring and bundling...')
        }
      }
    }
    
    if (successfulBundle) {
      console.log('\n🎉 Process completed successfully!')
    } else {
      console.log('\n❌ Maximum retries reached without success')
    }
    
    process.exit(successfulBundle ? 0 : 1)
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // EXECUTE
  // ═══════════════════════════════════════════════════════════════════════════
  main().catch(e => {
    console.error('Fatal error:', e)
    process.exit(1)
  })