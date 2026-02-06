import { Keypair } from '@solana/web3.js'
import bs58 from 'bs58'
import { readFileSync, writeFileSync } from 'fs'

// ═══════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════
async function main() {
  console.log('🔑 Private Key to Public Key Converter')
  console.log('━'.repeat(50) + '\n')
  
  // Get filename from command line argument
  const args = process.argv.slice(2)
  const inputFile = args[0] || './wallets.json'
  const outputFile = args[1] || inputFile.replace('.json', 'Public.json')
  
  console.log(`📁 Input file: ${inputFile}`)
  console.log(`📁 Output file: ${outputFile}\n`)
  
  // Read private keys
  let privateKeys: string[] = []
  
  try {
    const fileContent = readFileSync(inputFile, 'utf8')
    privateKeys = JSON.parse(fileContent) as string[]
    console.log(`✅ Found ${privateKeys.length} private keys\n`)
  } catch (e) {
    console.log(`❌ Could not read ${inputFile}`)
    console.log('\n📝 Usage:')
    console.log('   ts-node convertKeys.ts [inputFile] [outputFile]')
    console.log('\n📝 Examples:')
    console.log('   ts-node convertKeys.ts                              # Uses walletReceive.json')
    console.log('   ts-node convertKeys.ts wallets.json                 # Creates walletsPublic.json')
    console.log('   ts-node convertKeys.ts input.json output.json       # Custom names')
    return
  }
  
  // Convert to public keys
  const publicKeys: string[] = []
  const errors: number[] = []
  
  console.log('Converting:\n')
  
  for (let i = 0; i < privateKeys.length; i++) {
    try {
      const privateKey = privateKeys[i].trim()
      const keypair = Keypair.fromSecretKey(bs58.decode(privateKey))
      const publicKey = keypair.publicKey.toBase58()
      
      publicKeys.push(publicKey)
      
      // Show progress
      if (privateKeys.length <= 20) {
        // Show all if 20 or less
        console.log(`${(i + 1).toString().padStart(2)}. ${publicKey}`)
      } else if (i < 5 || i >= privateKeys.length - 5) {
        // Show first 5 and last 5 if more than 20
        console.log(`${(i + 1).toString().padStart(3)}. ${publicKey}`)
      } else if (i === 5) {
        console.log('    ...')
      }
      
    } catch (e) {
      errors.push(i)
      console.log(`❌ Error with key #${i + 1}: Invalid private key`)
    }
  }
  
  // Save public keys
  try {
    writeFileSync(outputFile, JSON.stringify(publicKeys, null, 2))
    console.log(`\n✅ Public keys saved to: ${outputFile}`)
  } catch (e) {
    console.log('\n❌ Error saving file:', e)
  }
  
  // Summary
  console.log('\n' + '━'.repeat(50))
  console.log('📊 Summary:')
  console.log(`   Total private keys: ${privateKeys.length}`)
  console.log(`   Successfully converted: ${publicKeys.length}`)
  if (errors.length > 0) {
    console.log(`   Failed: ${errors.length} (keys #${errors.map(i => i + 1).join(', ')})`)
  }
  
  // Show sample for verification
  if (publicKeys.length > 0) {
    console.log('\n📝 Sample (first public key):')
    console.log(`   ${publicKeys[0]}`)
  }
}

main().catch(e => {
  console.error('Fatal error:', e)
  process.exit(1)
})