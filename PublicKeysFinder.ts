import { Keypair } from '@solana/web3.js'
import bs58 from 'bs58'
import { readFileSync } from 'fs'

function main() {
  console.log('Private to Public Key Converter')
  console.log('━'.repeat(80))
  
  try {
    // Load private keys - change filename as needed
    const privateKeys = JSON.parse(
      readFileSync('./wallets.json', 'utf8')
    ) as string[]
    
    console.log(`Found ${privateKeys.length} private keys\n`)
    
    // Convert each private key
    privateKeys.forEach((privateKey, index) => {
      try {
        const keypair = Keypair.fromSecretKey(bs58.decode(privateKey))
        
        console.log(`[${index + 1}]`)
        console.log(`  Private: ${privateKey.slice(0, 10)}...${privateKey.slice(-10)}`)
        console.log(`  Public:  ${keypair.publicKey.toBase58()}`)
        console.log()
      } catch (e) {
        console.log(`[${index + 1}] ❌ Invalid private key\n`)
      }
    })
    
    // Also output just the public keys for easy copying
    console.log('─'.repeat(80))
    console.log('📋 Public keys only (for easy copying):')
    console.log('─'.repeat(80))
    
    privateKeys.forEach((privateKey) => {
      try {
        const keypair = Keypair.fromSecretKey(bs58.decode(privateKey))
        console.log(keypair.publicKey.toBase58())
      } catch {}
    })
    
  } catch (e) {
    console.error('Error:', e)
  }
}

main()