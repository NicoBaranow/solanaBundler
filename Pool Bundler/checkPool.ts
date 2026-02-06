import { Connection, PublicKey } from '@solana/web3.js'
import { Raydium } from '@raydium-io/raydium-sdk-v2'
import { getAssociatedTokenAddressSync } from '@solana/spl-token'
import { CONFIG, deployerKeypair } from './config'

async function diagnosePoolAndBalance() {
  console.log('🔍 Pool & Balance Diagnosis')
  console.log('━'.repeat(50))
  
  const connection = new Connection(CONFIG.RPC_URL, 'confirmed')
  
  try {
    // Initialize Raydium
    const raydium = await Raydium.load({
      connection,
      owner: deployerKeypair,
      disableFeatureCheck: true,
      disableLoadToken: false
    })

    // Get pool info using Raydium SDK
    const { poolInfo, poolKeys, rpcData } = await raydium.cpmm.getPoolInfoFromRpc(CONFIG.POOL_ID)
    const isTokenBase = poolInfo.mintA.address === CONFIG.TOKEN_ADDRESS
    
    console.log('📊 Pool Configuration:')
    console.log(`  Pool ID: ${CONFIG.POOL_ID}`)
    console.log(`  Mint A (base): ${poolInfo.mintA.address}`)
    console.log(`  Mint B (quote): ${poolInfo.mintB.address}`)
    console.log(`  Your token: ${CONFIG.TOKEN_ADDRESS}`)
    console.log(`  Token position: ${isTokenBase ? 'BASE (A)' : 'QUOTE (B)'}`)
    
    // Determine which is SOL
    const solMint = 'So11111111111111111111111111111111111111112'
    const isSolBase = poolInfo.mintA.address === solMint
    console.log(`  SOL position: ${isSolBase ? 'BASE (A)' : 'QUOTE (B)'}`)
    
    console.log('\n📈 Pool Reserves:')
    console.log(`  Base reserve: ${rpcData.baseReserve.toString()}`)
    console.log(`  Quote reserve: ${rpcData.quoteReserve.toString()}`)
    
    // Calculate reserves in UI amounts
    const baseReserveUI = rpcData.baseReserve.toNumber() / (10 ** poolInfo.mintA.decimals)
    const quoteReserveUI = rpcData.quoteReserve.toNumber() / (10 ** poolInfo.mintB.decimals)
    
    console.log(`  Base reserve (UI): ${baseReserveUI.toFixed(6)} ${poolInfo.mintA.symbol || 'tokens'}`)
    console.log(`  Quote reserve (UI): ${quoteReserveUI.toFixed(6)} ${poolInfo.mintB.symbol || 'tokens'}`)
    
    // Calculate ratio
    const ratio = isSolBase 
      ? baseReserveUI / quoteReserveUI  // SOL per TOKEN
      : quoteReserveUI / baseReserveUI  // SOL per TOKEN
    
    console.log(`\n💱 Price Ratio:`)
    console.log(`  1 ${isTokenBase ? poolInfo.mintA.symbol || 'TOKEN' : poolInfo.mintB.symbol || 'TOKEN'} = ${ratio.toFixed(9)} SOL`)
    console.log(`  1 SOL = ${(1/ratio).toFixed(2)} ${isTokenBase ? poolInfo.mintA.symbol || 'TOKEN' : poolInfo.mintB.symbol || 'TOKEN'}`)
    
    // Check deployer token balance
    const deployerAta = getAssociatedTokenAddressSync(
      new PublicKey(CONFIG.TOKEN_ADDRESS),
      deployerKeypair.publicKey
    )
    
    let deployerTokens = 0
    let tokenDecimals = 9
    let deployerTokensUI = '0'
    
    try {
      const tokenAccount = await connection.getTokenAccountBalance(deployerAta)
      deployerTokens = Number(tokenAccount.value.amount)
      tokenDecimals = tokenAccount.value.decimals
      deployerTokensUI = tokenAccount.value.uiAmountString!
      
      console.log(`\n💰 Deployer Balance:`)
      console.log(`  Tokens: ${deployerTokensUI} (${deployerTokens} raw)`)
      console.log(`  Token decimals: ${tokenDecimals}`)
      
    } catch {
      console.log(`\n💰 Deployer Balance:`)
      console.log(`  ❌ No token account found`)
      return
    }
    
    // Check SOL balance
    const deployerSolBalance = await connection.getBalance(deployerKeypair.publicKey)
    console.log(`  SOL: ${deployerSolBalance / 1e9} SOL`)
    
    // Calculate SOL needed for 100% of tokens
    console.log(`\n🔧 Liquidity Analysis:`)
    console.log(`Token is ${isTokenBase ? 'base' : 'quote'} side`)
    
    const inputAmountUI = parseFloat(deployerTokensUI)
    const requiredSol = inputAmountUI * ratio
    
    console.log(`\nBuilding liquidity transaction...`)
    console.log(`🔍 Adding liquidity with:`)
    console.log(`   • Token position: ${isTokenBase ? 'BASE' : 'QUOTE'}`)
    console.log(`   • Adding: ${deployerTokensUI} tokens`)
    console.log(`   • baseIn: ${isTokenBase} (adding ${isTokenBase ? 'BASE (TOKEN)' : 'QUOTE (TOKEN)'})`)
    console.log(`   • Required SOL: ${requiredSol.toFixed(9)} SOL`)
    console.log(`   • Available SOL: ${deployerSolBalance / 1e9} SOL`)
    
    // Analysis
    const hasEnoughSol = deployerSolBalance >= (requiredSol * 1e9 + 0.01 * 1e9)
    console.log(`   • Can add 100%: ${hasEnoughSol ? '✅ YES' : '❌ NO'}`)
    
    if (!hasEnoughSol) {
      const maxTokensWithCurrentSol = (deployerSolBalance / 1e9 - 0.01) / ratio
      const maxPercentage = (maxTokensWithCurrentSol / inputAmountUI) * 100
      console.log(`   • Max with current SOL: ${maxTokensWithCurrentSol.toFixed(6)} tokens (${maxPercentage.toFixed(1)}%)`)
    }
    
    console.log(`\n📋 Summary:`)
    console.log(`   • Pool ratio: 1 TOKEN = ${ratio.toFixed(9)} SOL`)
    console.log(`   • Your tokens: ${deployerTokensUI}`)
    console.log(`   • SOL needed: ${requiredSol.toFixed(9)} SOL`)
    console.log(`   • SOL available: ${deployerSolBalance / 1e9} SOL`)
    console.log(`   • Status: ${hasEnoughSol ? '✅ Ready to add 100%' : '⚠️ Need more SOL'}`)
    
  } catch (e: any) {
    console.log(`❌ Error: ${e.message}`)
    console.log(e)
  }
}

diagnosePoolAndBalance().catch(console.error)