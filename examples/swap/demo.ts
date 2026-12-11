import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SetPublicAuthwitContractInteraction } from '@aztec-labs/aztec.js/authorization';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { publishContractClass, publishInstance } from '@aztec-labs/aztec.js/deployment';
import { TokenContract } from '@aztec-labs/noir-contracts.js/Token';
import { AuthRegistryArtifact, getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { erc20Abi, getContract, type Hex } from 'viem';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { registerProxy, requireDiscovery } from '../../src/custom.ts';
import { ethereum, evmWallet } from '../../src/ethereum.ts';
import { newId } from '../../src/operations.ts';
import { artifact, has, save } from '../../src/state.ts';

requireDiscovery();
const az = await aztec();
try {
  const { wallet, user: alice, operator } = az;
  const adminTx = { from: operator, wait: checkpointWait };
  const aliceTx = { from: alice, wait: checkpointWait };
  const rpc = ethereum();
  const client = { public: rpc, wallet: evmWallet() };
  async function mined(hash: Hex) {
    const receipt = await rpc.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', hash);
    return receipt;
  }

  const vaultArtifact = artifact('SwapVault');
  const { contractAddress } = await mined(await client.wallet.deployContract({
    abi: vaultArtifact.abi, bytecode: vaultArtifact.bytecode.object,
  }));
  assert.ok(contractAddress);
  const vault = getContract({ address: contractAddress, abi: vaultArtifact.abi, client });
  const pool = getContract({ address: await vault.read.pool(), abi: artifact('SwapPool', 'SwapVault').abi, client });
  const ercA = getContract({ address: await vault.read.tokenA(), abi: erc20Abi, client });
  const ercB = getContract({ address: await vault.read.tokenB(), abi: erc20Abi, client });

  // This minimal network starts without the standard registry for public token spending approvals.
  const { instance, contractClass } = await getStandardAuthRegistry();
  if (!(await wallet.getContractClassMetadata(contractClass.id)).isContractClassPubliclyRegistered) {
    await (await publishContractClass(wallet, AuthRegistryArtifact)).send(adminTx);
  }
  if (!(await wallet.getContractMetadata(instance.address)).isContractPublished) {
    await publishInstance(wallet, instance).send(adminTx);
  }
  const { contract: tokenA } = await TokenContract.deploy(wallet, operator, 'Backed A', 'A', 0).send(adminTx);
  const { contract: tokenB } = await TokenContract.deploy(wallet, operator, 'Backed B', 'B', 0).send(adminTx);
  const appArtifact = loadContractArtifact(JSON.parse(readFileSync(
    new URL('./noir/target/eez_swap-TokenSwap.json', import.meta.url), 'utf8',
  )));
  const target = await registerEthereumProxy(az, vault.address);
  const { contract: app } = await Contract.deploy(wallet, appArtifact, [
    target.proxy, alice, tokenA.address, tokenB.address,
  ]).send(adminTx);
  const remote = await registerProxy(az, app.address.toString());
  await mined(await vault.write.bindProxy([remote.proxy]));
  await tokenA.methods.mint_to_private(alice, 100n).send(adminTx);
  await new BatchCall(wallet, [
    tokenA.methods.set_minter(operator, false),
    tokenB.methods.set_minter(app.address, true),
    tokenB.methods.set_minter(operator, false),
  ]).send(adminTx);
  async function balances(token: TokenContract, erc: typeof ercA) {
    const [privateBalance, publicBalance, supply, backing, reserve] = await Promise.all([
      token.methods.balance_of_private(alice).simulate({ from: alice }),
      token.methods.balance_of_public(alice).simulate({ from: alice }),
      token.methods.total_supply().simulate({ from: alice }),
      erc.read.balanceOf([vault.address]), erc.read.balanceOf([pool.address]),
    ]);
    assert.equal(supply.result, backing, 'Aztec supply must equal the underlying ERC-20 in the vault');
    return { private: privateBalance.result, public: publicBalance.result, backing, reserve };
  }
  async function state() {
    return { a: await balances(tokenA, ercA), b: await balances(tokenB, ercB) };
  }

  const amount = 30n;
  const staleId = newId();
  const swapId = newId();
  const nextNonce = async () => BigInt((await app.methods.next_burn_nonce().simulate({ from: alice })).result);
  const nonce = await nextNonce();
  const burnApproval = await SetPublicAuthwitContractInteraction.create(wallet, alice, {
    caller: app.address, action: tokenA.methods.burn_public(alice, amount, nonce),
  }, true);
  await new BatchCall(wallet, [
    tokenA.methods.transfer_to_public(alice, alice, amount, 0),
    burnApproval,
  ]).send(aliceTx);
  const unshielded = await state();
  assert.deepEqual(unshielded, {
    a: { private: 70n, public: 30n, backing: 100n, reserve: 1000n },
    b: { private: 0n, public: 0n, backing: 0n, reserve: 2000n },
  });
  console.log('Unshielded 30 A from Alice’s private balance', unshielded);

  const swap = (minimumOut: bigint) => noirCalldata('swap(u128,u128)', [amount.toString(), minimumOut.toString()]);

  // Another trader changes the actual pool price after the composer quotes but before settlement.
  const firstQuote = await pool.read.quote([amount]);
  assert.equal(firstQuote, 58n);
  await mined(await ercA.write.approve([pool.address, 100n]));
  const checkpoint = await az.node.getCheckpointNumber();
  const failed = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      await mined(await pool.write.swap([100n, 181n]));
      assert.equal(await pool.read.quote([amount]), 48n);
      await assert.rejects(vault.simulate.swap([amount, firstQuote], { account: remote.proxy }), /minimum output/);
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, remote.noirApp, await swap(firstQuote), staleId);
  assert.equal(failed.status, 'reverted');
  assert.ok(has('attempt-' + staleId), 'the publisher must have attempted the quoted settlement');
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.equal(await nextNonce(), nonce);
  assert.deepEqual(await state(), {
    a: { ...unshielded.a, reserve: 1100n }, b: { ...unshielded.b, reserve: 1819n },
  });
  console.log('PASS the swap requiring', firstQuote.toString(), 'B reverted. Alice retained 30 public A.');

  const freshQuote = await pool.read.quote([amount]);
  const swapRequest = { to: remote.noirApp, data: await swap(freshQuote), id: swapId };
  const receipt = await composeAztec(az, swapRequest.to, swapRequest.data, swapId);
  assert.equal(receipt.status, 'settled');
  assert.equal(receipt.results.length, 1);
  const output = BigInt(receipt.results[0]);
  assert.equal(output, freshQuote);
  const swapped = await state();
  assert.equal(await nextNonce(), nonce + 1n);
  assert.deepEqual(swapped, {
    a: { private: 70n, public: 0n, backing: 70n, reserve: 1130n },
    b: { private: 0n, public: output, backing: output, reserve: 1819n - output },
  });
  assert.deepEqual(await composeAztec(az, swapRequest.to, swapRequest.data, swapId), receipt);
  console.log('Aztec -> Ethereum, swapped 30 A for', output.toString(), 'B through EEZ', receipt);

  await tokenB.methods.transfer_to_private(alice, output).send(aliceTx);
  assert.deepEqual(await state(), { ...swapped, b: { ...swapped.b, public: 0n, private: output } });
  console.log('Shielded', output.toString(), 'B into Alice’s private balance');

  await tokenB.methods.transfer_in_private(alice, operator, 1n, 0).send(aliceTx);
  assert.deepEqual(await state(), { ...swapped, b: { ...swapped.b, public: 0n, private: output - 1n } });
  const recipient = await tokenB.methods.balance_of_private(operator).simulate({ from: operator });
  assert.equal(recipient.result, 1n);
  console.log('PASS Alice spent 1 B privately and retains', (output - 1n).toString(), 'private B');

  const deploymentFile = 'swap-deployment-' + swapId;
  save(deploymentFile, {
    ...remote, evmApp: vault.address, vaultProxy: target.proxy, router: target.router, pool: pool.address, ercA: ercA.address, ercB: ercB.address,
    tokenA: tokenA.address.toString(), tokenB: tokenB.address.toString(), alice: alice.toString(),
  });
  save('swap-request', swapRequest);
  console.log('Retrieve the settled swap receipt with');
  console.log(`./eez compose --chain aztec --id ${swapId} ${remote.noirApp} 'swap(u128,u128)' ${amount} ${freshQuote}`);
} finally {
  await az.wallet.stop();
}
