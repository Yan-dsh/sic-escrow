// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {SICEscrow} from "../src/SICEscrow.sol";
import {SICEscrowV04} from "../contracts/SICEscrowV04.sol";
import {BlocklistUSDC} from "./mocks/BlocklistUSDC.sol";

/// @notice Reproductions for the findings in docs/reviews/v0.4-testnet-report.md.
/// @dev Every test asserts the behavior of the draft as written, so a fix flips a test and shows up in review.
///      These are not happy-path tests; test/SICEscrowV04.t.sol keeps those.
contract SICEscrowV04FindingsTest is Test {
    uint64 internal constant REVIEW_WINDOW = 3 days;
    uint256 internal constant TASK = 1_000_000;

    MockUSDC internal usdc;
    SICEscrowV04 internal escrow;
    address internal poster = makeAddr("poster");
    address internal worker = makeAddr("worker");
    address internal stranger = makeAddr("stranger");
    address internal treasury = makeAddr("treasury");
    address internal arbiter = makeAddr("arbiter");

    function setUp() public {
        usdc = new MockUSDC();
        escrow = new SICEscrowV04(address(usdc), treasury, arbiter, 50, REVIEW_WINDOW, false);
        usdc.mint(poster, 1_000e6);
        vm.prank(poster);
        usdc.approve(address(escrow), type(uint256).max);
    }

    /// F1: a disputed task has exactly one exit, the arbiter. If that address never acts the escrow is locked
    /// forever: refund, accept, finalize and a stranger's resolve all revert, and time does not help.
    function test_F1_disputedTaskHasNoExitWithoutTheArbiter() public {
        uint256 id = _hireSubmitDispute(worker, address(0));

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.NotRefundable.selector, SICEscrowV04.Status.Disputed));
        escrow.refundTask(id);

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.InvalidStatus.selector, SICEscrowV04.Status.Disputed));
        escrow.finalizeTask(id);

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.InvalidStatus.selector, SICEscrowV04.Status.Disputed));
        vm.prank(poster);
        escrow.acceptTask(id);

        vm.expectRevert(SICEscrowV04.NotArbiter.selector);
        vm.prank(stranger);
        escrow.resolveDispute(id, 5_000);

        vm.warp(block.timestamp + 3650 days);
        vm.expectRevert(SICEscrowV04.NotArbiter.selector);
        vm.prank(stranger);
        escrow.resolveDispute(id, 5_000);

        assertEq(escrow.totalEscrowed(), TASK);
        assertEq(usdc.balanceOf(address(escrow)), TASK);
    }

    /// F2: the per-task arbiter is stored without checking that the address exists or can act.
    /// A typo or a dead key is permanent: the task can never leave Disputed.
    function test_F2_perTaskArbiterTypoIsPermanent() public {
        address typo = address(0xBEEF);
        vm.prank(poster);
        uint256 id = escrow.postAndAssign(TASK, _deadline(), keccak256("spec"), worker, typo);
        vm.prank(worker);
        escrow.submitResult(id, keccak256("result"));
        vm.prank(poster);
        escrow.disputeTask(id, keccak256("reason"));

        assertEq(escrow.effectiveArbiter(id), typo);
        assertEq(typo.code.length, 0);

        vm.expectRevert(SICEscrowV04.NotArbiter.selector);
        escrow.resolveDispute(id, 0);
        vm.expectRevert(SICEscrowV04.NotArbiter.selector);
        vm.prank(arbiter);
        escrow.resolveDispute(id, 0);

        vm.warp(block.timestamp + 3650 days);
        assertEq(uint8(escrow.getTask(id).status), uint8(SICEscrowV04.Status.Disputed));
        assertEq(escrow.claimable(poster), 0);
    }

    /// F3: one proposal from any address, costing that address only gas, removes cancelTask for the rest of
    /// the deadline. The poster cannot get the money back until the deadline passes, however long that is.
    function test_F3_singleJunkProposalLocksThePosterUntilTheDeadline() public {
        uint64 deadline = uint64(block.timestamp + 30 days);
        vm.prank(poster);
        uint256 id = escrow.postBounty(TASK, deadline, keccak256("spec"), address(0));

        vm.prank(stranger);
        escrow.submitProposal(id, keccak256("junk"));

        vm.expectRevert(SICEscrowV04.ProposalsPending.selector);
        vm.prank(poster);
        escrow.cancelTask(id);

        vm.expectRevert(SICEscrowV04.DeadlineNotReached.selector);
        escrow.refundTask(id);

        vm.warp(deadline + 1);
        escrow.refundTask(id);
        assertEq(escrow.claimable(poster), TASK);
    }

    /// F4: proposals are not enumerable on chain. proposalCount counts addresses, not proposals, so a client
    /// that wants to show the poster the candidates has to index ProposalSubmitted logs.
    function test_F4_proposalsAreNotEnumerableAndCountIsPerAddress() public {
        vm.prank(poster);
        uint256 id = escrow.postBounty(TASK, _deadline(), keccak256("spec"), address(0));
        vm.prank(worker);
        escrow.submitProposal(id, keccak256("first"));
        vm.prank(worker);
        escrow.submitProposal(id, keccak256("second"));
        assertEq(escrow.proposalCount(id), 1);

        vm.prank(stranger);
        escrow.submitProposal(id, keccak256("third"));
        assertEq(escrow.proposalCount(id), 2);

        assertEq(escrow.proposals(id, worker), keccak256("second"));
        assertEq(escrow.proposals(id, stranger), keccak256("third"));
    }

    /// F5: v0.4 dropped previewResolve. v0.3 has it, so an arbiter or an agent quoting a split loses the view.
    function test_F5_previewResolveIsGoneComparedWithV03() public {
        SICEscrow v03 = new SICEscrow(address(usdc), treasury, arbiter, 50, REVIEW_WINDOW, false);
        vm.prank(poster);
        usdc.approve(address(v03), type(uint256).max);
        vm.prank(poster);
        uint256 v03Id = v03.postAndAssign(TASK, _deadline(), keccak256("spec"), worker);

        (bool okV03,) = address(v03).call(abi.encodeWithSignature("previewResolve(uint256,uint16)", v03Id, 5_000));
        (bool okV04,) = address(escrow).call(abi.encodeWithSignature("previewResolve(uint256,uint16)", 1, 5_000));
        assertTrue(okV03);
        assertTrue(!okV04);
    }

    /// F6: selecting a bounty proposal is irreversible. The worker cannot replace the hash, the poster cannot
    /// unselect, and neither cancel nor refund works from Submitted.
    function test_F6_selectedBountySubmissionIsIrreversible() public {
        vm.prank(poster);
        uint256 id = escrow.postBounty(TASK, _deadline(), keccak256("spec"), address(0));
        vm.prank(worker);
        escrow.submitProposal(id, keccak256("first"));
        vm.prank(poster);
        escrow.selectSubmission(id, worker);

        vm.expectRevert(SICEscrowV04.BountyMode.selector);
        vm.prank(worker);
        escrow.submitResult(id, keccak256("second"));

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.InvalidStatus.selector, SICEscrowV04.Status.Submitted));
        vm.prank(worker);
        escrow.submitProposal(id, keccak256("second"));

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.NotCancellable.selector, SICEscrowV04.Status.Submitted));
        vm.prank(poster);
        escrow.cancelTask(id);

        vm.expectRevert(abi.encodeWithSelector(SICEscrowV04.NotRefundable.selector, SICEscrowV04.Status.Submitted));
        vm.warp(_deadline() + 1);
        escrow.refundTask(id);

        escrow.finalizeTask(id);
        assertEq(escrow.claimable(worker), 995_000);
    }

    /// F7: paymentChallenge reports amount 0 once the task is settled, although the design calls it the locked
    /// amount. An x402 handler reading it after accept sees nothing owed.
    function test_F7_paymentChallengeAmountIsZeroAfterSettlement() public {
        uint256 id = _hireAccept(worker);
        SICEscrowV04.Challenge memory challenge = escrow.paymentChallenge(id);
        assertEq(challenge.amount, 0);
        assertEq(uint8(challenge.status), uint8(SICEscrowV04.Status.Accepted));
        assertEq(escrow.claimable(worker), 995_000);
    }

    /// F8: the EIP-712 domain version is "0.4.0" while VERSION is "SICEscrow-0.4.0-draft". A client that
    /// derives the domain from VERSION produces a digest the contract will not accept.
    function test_F8_domainVersionDoesNotMatchTheVersionString() public view {
        assertEq(escrow.VERSION(), "SICEscrow-0.4.0-draft");
        bytes32 fromCode = _domainSeparator(keccak256(bytes("SICEscrow")), keccak256(bytes("0.4.0")));
        bytes32 fromVersion = _domainSeparator(keccak256(bytes(escrow.VERSION())), keccak256(bytes(escrow.VERSION())));
        assertEq(escrow.DOMAIN_SEPARATOR(), fromCode);
        assertTrue(escrow.DOMAIN_SEPARATOR() != fromVersion);
    }

    /// F9: previewRelease returns zeros after settlement, so a caller polling it cannot tell "paid" from "nothing".
    function test_F9_previewReleaseIsZeroAfterSettlement() public {
        uint256 id = _hireAndSubmit(worker);
        (uint256 net, uint256 fee,) = escrow.previewRelease(id);
        assertEq(net, 995_000);
        assertEq(fee, 5_000);

        vm.prank(poster);
        escrow.acceptTask(id);
        (uint256 netAfter, uint256 feeAfter,) = escrow.previewRelease(id);
        assertEq(netAfter, 0);
        assertEq(feeAfter, 0);
    }

    /// F10: a poster can name itself the per-task arbiter, dispute its own task after the work is in, and award
    /// the worker nothing. The design says a worker should refuse such a task; nothing on chain enforces it.
    function test_F10_posterCanArbitrateItsOwnTaskToZero() public {
        vm.prank(poster);
        uint256 id = escrow.postAndAssign(TASK, _deadline(), keccak256("spec"), worker, poster);
        vm.prank(worker);
        escrow.submitResult(id, keccak256("result"));
        vm.prank(poster);
        escrow.disputeTask(id, keccak256("reason"));
        vm.prank(poster);
        escrow.resolveDispute(id, 0);

        assertEq(escrow.claimable(worker), 0);
        assertEq(escrow.claimable(poster), TASK);
    }

    /// F11: a blocklisted worker recovers with claimFor, but the credited balance has no timeout and no owner
    /// sweep. If the worker's key is gone the USDC stays in the contract forever. This test proves the recovery
    /// path works and that a lost key has no fallback.
    function test_F11_blocklistedWorkerRecoversOnlyWithTheWorkerKey() public {
        BlocklistUSDC token = new BlocklistUSDC();
        SICEscrowV04 boxed = new SICEscrowV04(address(token), treasury, arbiter, 50, REVIEW_WINDOW, false);
        token.mint(poster, 100e6);
        vm.prank(poster);
        token.approve(address(boxed), type(uint256).max);
        vm.prank(poster);
        uint256 id = boxed.postAndAssign(100e6, _deadline(), keccak256("spec"), worker, address(0));
        vm.prank(worker);
        boxed.submitResult(id, keccak256("result"));
        token.setBlocked(worker, true);
        vm.warp(block.timestamp + REVIEW_WINDOW);
        boxed.finalizeTask(id);
        assertEq(boxed.claimable(worker), 99_500_000);

        vm.expectRevert(bytes("blocked recipient"));
        vm.prank(worker);
        boxed.claim(worker, 99_500_000);

        vm.expectRevert(SICEscrowV04.ClaimAmount.selector);
        vm.prank(poster);
        boxed.claim(poster, 99_500_000);

        assertEq(token.balanceOf(address(boxed)), 100e6);
    }

    function _hireAndSubmit(address worker_) internal returns (uint256 id) {
        vm.prank(poster);
        id = escrow.postAndAssign(TASK, _deadline(), keccak256("spec"), worker_, address(0));
        vm.prank(worker_);
        escrow.submitResult(id, keccak256("result"));
    }

    function _hireAccept(address worker_) internal returns (uint256 id) {
        id = _hireAndSubmit(worker_);
        vm.prank(poster);
        escrow.acceptTask(id);
    }

    function _hireSubmitDispute(address worker_, address taskArbiter) internal returns (uint256 id) {
        vm.prank(poster);
        id = escrow.postAndAssign(TASK, _deadline(), keccak256("spec"), worker_, taskArbiter);
        vm.prank(worker_);
        escrow.submitResult(id, keccak256("result"));
        vm.prank(poster);
        escrow.disputeTask(id, keccak256("reason"));
    }

    function _domainSeparator(bytes32 name, bytes32 version) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                name,
                version,
                block.chainid,
                address(escrow)
            )
        );
    }

    function _deadline() internal view returns (uint64) {
        return uint64(block.timestamp + 7 days);
    }
}
