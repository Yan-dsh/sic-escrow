// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SICEscrowV04} from "../contracts/SICEscrowV04.sol";

/// @notice Deploys the v0.4 prototype for the issue #26 testnet exercise.
/// @dev Testnet only. Anvil (31337, 1337) and Base Sepolia (84532) are accepted; Base mainnet is refused.
///      On Anvil, with no USDC_ADDRESS, a MockUSDC is deployed and, when MINT_TO is set, funded.
///      On Base Sepolia, USDC_ADDRESS defaults to Circle's Base Sepolia USDC from .env.example.
///      The v0.3 script in this repository deploys SICEscrow, so it cannot be reused for v0.4.
contract DeployV04 is Script {
    uint256 internal constant ANVIL = 31337;
    uint256 internal constant ANVIL_LEGACY = 1337;
    uint256 internal constant BASE_SEPOLIA = 84532;

    /// @dev Circle USDC on Base Sepolia (chain id 84532). Also listed in .env.example.
    address internal constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    function run() external {
        uint256 chainId = block.chainid;
        bool local = chainId == ANVIL || chainId == ANVIL_LEGACY;
        if (!local && chainId != BASE_SEPOLIA) {
            revert("DeployV04: testnet only. Anvil 31337/1337 or Base Sepolia 84532. Never Base mainnet.");
        }

        string memory usdcRaw = vm.envOr("USDC_ADDRESS", string(""));
        address usdc = bytes(usdcRaw).length == 0 ? address(0) : vm.parseAddress(usdcRaw);
        if (usdc == address(0)) {
            if (!local) usdc = BASE_SEPOLIA_USDC;
        }

        address treasury = vm.envAddress("FEE_RECIPIENT");
        address arbiter = vm.envAddress("ARBITER");

        uint256 feeRaw = vm.envOr("FEE_BPS", uint256(50));
        if (feeRaw > type(uint16).max) revert("DeployV04: FEE_BPS does not fit in uint16");
        uint16 feeBps = uint16(feeRaw);

        uint256 reviewRaw = vm.envOr("REVIEW_WINDOW", uint256(3 days));
        if (reviewRaw > type(uint64).max) revert("DeployV04: REVIEW_WINDOW does not fit in uint64");
        uint64 reviewWindow = uint64(reviewRaw);

        uint256 taskCap = vm.envOr("MAX_TASK_AMOUNT", uint256(100e6));
        uint256 tvlCap = vm.envOr("MAX_TOTAL_ESCROWED", uint256(1_000e6));
        if (taskCap == 0 || taskCap > 100e6) revert("DeployV04: MAX_TASK_AMOUNT exceeds the hard ceiling");
        if (tvlCap == 0 || tvlCap > 1_000e6) revert("DeployV04: MAX_TOTAL_ESCROWED exceeds the hard ceiling");
        if (taskCap > tvlCap) revert("DeployV04: MAX_TASK_AMOUNT exceeds MAX_TOTAL_ESCROWED");

        address mintTo = vm.envOr("MINT_TO", address(0));
        uint256 mintAmount = vm.envOr("MINT_AMOUNT", uint256(1_000e6));

        uint256 deployerKey = vm.envUint("PRIVATE_KEY");

        vm.startBroadcast(deployerKey);
        if (usdc == address(0)) {
            usdc = address(new MockUSDC());
            if (mintTo != address(0)) MockUSDC(usdc).mint(mintTo, mintAmount);
        }
        SICEscrowV04 escrow = new SICEscrowV04(usdc, treasury, arbiter, feeBps, reviewWindow, false);
        escrow.setMaxTaskAmount(taskCap);
        escrow.setMaxTotalEscrowed(tvlCap);
        vm.stopBroadcast();

        console2.log("SIC_ESCROW_V04", address(escrow));
        console2.log("SIC_USDC", usdc);
        console2.log("CHAIN_ID", chainId);
        console2.log("DEPLOYER", vm.addr(deployerKey));
        console2.log("FEE_RECIPIENT", treasury);
        console2.log("ARBITER", arbiter);
        console2.log("FEE_BPS", uint256(feeBps));
        console2.log("REVIEW_WINDOW", uint256(reviewWindow));
        console2.log("MAX_TASK_AMOUNT", taskCap);
        console2.log("MAX_TOTAL_ESCROWED", tvlCap);
        console2.log("VERSION_STRING", escrow.VERSION());
        console2.log("NOT_AUDITED", uint256(1));
    }
}
