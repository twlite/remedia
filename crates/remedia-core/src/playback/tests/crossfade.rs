use super::*;
use crate::CrossfadeCurve;

#[test]
fn unknown_duration_stream_completes_without_promoting_a_ready_stage() {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};

    let bytes = include_bytes!("../../../tests/fixtures/generated-tone.mp3");
    let (source, writer) = InputSource::byte_stream(4096).unwrap();
    writer.write(bytes).unwrap();
    writer.finish().unwrap();
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1000, 5000).unwrap()))
        .unwrap();
    let (output, gate) = GateOutput::new();

    let info = session.play(source, output).unwrap();
    assert_eq!(info.duration, None);
    assert!(gate.wait_for_calls(1));

    let incoming = TempWave::constant(144_000, 4096);
    session
        .stage_next(
            incoming.source(),
            StageIdentity {
                expected_generation: session.source_generation(),
                entry_id: "next".to_owned(),
                queue_revision: 1,
                source_revision: 0,
            },
        )
        .unwrap();
    let deadline = Instant::now() + TEST_TIMEOUT;
    while !session
        .staged_source()
        .is_some_and(|stage| stage.state == StageState::Ready)
    {
        assert!(Instant::now() < deadline, "stage did not become ready");
        thread::sleep(Duration::from_millis(1));
    }

    gate.release(usize::MAX);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 1);
    assert_eq!(session.duration(), None);
    assert!(session.position().submitted > Duration::ZERO);
    assert!(gate.snapshot().finished);
    assert!(
        !session.take_crossfade_events().iter().any(|event| matches!(
            event,
            CrossfadeEvent::PrepareRequested { .. } | CrossfadeEvent::TransitionStarted { .. }
        ))
    );
    session.stop().unwrap();
}

#[test]
#[ignore = "continuous promotion resource audit; run alone with --ignored --nocapture"]
fn resource_audit_continuous_promotions_preserve_timeline_and_release_stages() {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};

    const PROMOTIONS: usize = 100;

    let source = TempWave::constant(144_000, 4096);
    let baseline = remedia_resources::collect();
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1_000, 5_000).unwrap()))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();

    let mut next_call = 1;
    let mut submitted = 0;
    let mut completed = 0;
    let mut owners = Vec::with_capacity(PROMOTIONS);

    while completed < PROMOTIONS {
        assert!(
            gate.wait_for_calls(next_call),
            "output stopped at call {next_call}: state={:?}, submitted={submitted}, completed={completed}, generation={}, error={:?}, queued={:?}",
            session.state(),
            session.source_generation(),
            session.last_error(),
            session.take_crossfade_events(),
        );

        for event in session.take_crossfade_events() {
            match event {
                CrossfadeEvent::PrepareRequested { generation, .. } if submitted < PROMOTIONS => {
                    session
                        .stage_next(
                            source.source(),
                            StageIdentity {
                                expected_generation: generation,
                                entry_id: format!("resource-audit-{submitted}"),
                                queue_revision: submitted as u64,
                                source_revision: 1,
                            },
                        )
                        .unwrap();
                    owners.push(Arc::downgrade(lock(&session.stage).as_ref().unwrap()));
                    submitted += 1;

                    let deadline = Instant::now() + TEST_TIMEOUT;
                    while !session
                        .staged_source()
                        .is_some_and(|stage| stage.state == StageState::Ready)
                    {
                        assert!(Instant::now() < deadline, "stage did not become ready");
                        thread::sleep(Duration::from_millis(1));
                    }
                }
                CrossfadeEvent::TransitionCompleted { .. } => completed += 1,
                CrossfadeEvent::EventsDropped { .. }
                | CrossfadeEvent::StageFailed { .. }
                | CrossfadeEvent::TransitionCancelled { .. } => {
                    panic!("continuous promotion lost events or failed: {event:?}");
                }
                _ => {}
            }
        }

        gate.release(1);
        next_call += 1;
    }

    gate.release(usize::MAX);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(submitted, PROMOTIONS);
    assert_eq!(session.source_generation(), (PROMOTIONS + 1) as u64);
    // 101 three-second sources, with 100 overlaps of one second each.
    assert_eq!(session.position().submitted, Duration::from_secs(203));
    let snapshot = gate.snapshot();
    assert_eq!(snapshot.accepted.len(), 10_150);
    assert!(
        snapshot
            .accepted
            .windows(2)
            .all(|pair| pair[0].0 + 960 == pair[1].0)
    );
    assert!(snapshot.finished);

    session.stop().unwrap();
    assert!(owners.iter().all(|owner| owner.upgrade().is_none()));
    drop(session);
    let after = remedia_resources::collect();
    if let (Some(before), Some(after)) = (baseline.open_handles, after.open_handles) {
        assert!(after <= before);
    }

    println!(
        "RESOURCE_AUDIT_PROMOTIONS {}",
        serde_json::json!({
            "promotions": completed,
            "outputSampleFrames": 10_150 * 960,
            "timelineSeconds": 203,
            "retainedStages": owners.iter().filter(|owner| owner.upgrade().is_some()).count(),
            "baseline": baseline,
            "after": after,
            "nativeHeapBytes": null,
        })
    );
}

struct ThreadWake(thread::Thread);

impl std::task::Wake for ThreadWake {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.0.unpark();
    }
}

#[test]
fn event_waiter_wakes_for_natural_completion_without_a_terminal_crossfade_event() {
    use super::super::{CrossfadeConfig, CrossfadeEvent};

    let source = TempWave::constant(48_000, 4_096);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1_000, 5_000).unwrap()))
        .unwrap();
    session.play(source.source(), NullOutput::new()).unwrap();

    let waker = Waker::from(Arc::new(ThreadWake(thread::current())));
    let mut context = std::task::Context::from_waker(&waker);
    let mut revision = session.crossfade_events_revision();
    let deadline = Instant::now() + TEST_TIMEOUT;

    while !matches!(
        session.state(),
        PlaybackState::Completed | PlaybackState::Failed | PlaybackState::Stopped
    ) && Instant::now() < deadline
    {
        let mut wait = Box::pin(session.wait_for_crossfade_events(revision));

        match std::future::Future::poll(wait.as_mut(), &mut context) {
            std::task::Poll::Pending => thread::park_timeout(Duration::from_millis(20)),
            std::task::Poll::Ready(next_revision) => {
                revision = next_revision;
                session.take_crossfade_events();
            }
        }
    }

    assert_eq!(session.state(), PlaybackState::Completed);
    assert!(session.take_crossfade_events().iter().all(|event| matches!(
        event,
        CrossfadeEvent::EventsDropped { .. } | CrossfadeEvent::PrepareRequested { .. }
    )));
}

fn opted_in_crossfade_promotes_staged_decoder_without_restarting_output_with(
    curve: CrossfadeCurve,
) {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};

    let outgoing = TempWave::constant(480_000, 8_000);
    let incoming = TempWave::constant(480_000, -8_000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(
            CrossfadeConfig::new(5_000, 30_000)
                .unwrap()
                .with_curve(curve),
        ))
        .expect("crossfade options accepted while idle");
    let (output, gate) = GateOutput::new();
    let initial = session
        .play(outgoing.source(), output)
        .expect("outgoing source opened");
    assert_eq!(initial.duration, Some(Duration::from_secs(10)));
    assert_eq!(
        session.processing_mode(),
        Some(PlaybackProcessingMode::Transcoding)
    );
    assert!(gate.wait_for_calls(1));
    assert_eq!(session.active_stage(), None);

    let identity = StageIdentity {
        expected_generation: session.source_generation(),
        entry_id: "entry-b".to_string(),
        queue_revision: 1,
        source_revision: 0,
    };
    let first = session
        .stage_next(incoming.source(), identity.clone())
        .expect("stage source accepted");
    assert!(matches!(
        first.state,
        StageState::Preparing | StageState::Ready
    ));
    let duplicate = session
        .stage_next(incoming.source(), identity)
        .expect("duplicate stage is idempotent");
    assert!(matches!(
        duplicate.state,
        StageState::Preparing | StageState::Ready
    ));

    let deadline = Instant::now() + TEST_TIMEOUT;
    while !matches!(
        session.staged_source().map(|stage| stage.state),
        Some(StageState::Ready)
    ) && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        session.staged_source().map(|stage| stage.state),
        Some(StageState::Ready),
        "the next source should decode into its bounded buffer",
    );

    let prepared = lock(&session.stage).as_ref().cloned().unwrap();
    gate.release(250);
    advance_buffered_fade(&gate, &prepared, 251, 500);
    gate.release(1_000);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 2);
    assert_eq!(
        session.active_stage().map(|stage| stage.entry_id),
        Some("entry-b".to_string()),
        "promotion records which staged entry is now the active source",
    );
    let frames = gate.snapshot();
    assert!(frames.finished);
    // 10 seconds outgoing + 10 seconds incoming - 5 seconds overlapped.
    let frame_count = frames.accepted.len();
    assert!(
        (740..=770).contains(&frame_count),
        "crossfading should produce approximately 15 seconds of 20ms frames, got {frame_count}",
    );
    assert!(
        frames
            .accepted
            .windows(2)
            .all(|frames| { frames[0].0 + 960 == frames[1].0 })
    );

    let events = session.take_crossfade_events();
    assert!(events.iter().any(|event| matches!(
        event,
        CrossfadeEvent::PrepareRequested { generation: 1, .. }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        CrossfadeEvent::TransitionStarted {
            outgoing_generation: 1,
            incoming_generation: 2,
            ..
        }
    )));
    assert!(events.iter().any(|event| matches!(
        event,
        CrossfadeEvent::TransitionCompleted {
            outgoing_generation: 1,
            incoming_generation: 2,
            ..
        }
    )));
}

#[test]
fn opted_in_crossfade_promotes_staged_decoder_without_restarting_output() {
    opted_in_crossfade_promotes_staged_decoder_without_restarting_output_with(
        CrossfadeCurve::EqualPower,
    );
}

#[test]
fn opted_in_crossfade_promotes_staged_decoder_without_restarting_output_with_the_adaptive_curve() {
    opted_in_crossfade_promotes_staged_decoder_without_restarting_output_with(
        CrossfadeCurve::Adaptive,
    );
}

#[test]
fn normal_playback_cannot_stage_without_crossfade_opt_in() {
    use super::super::StageIdentity;
    let source = TempWave::constant(48_000, 4_096);
    let session = PlaybackSession::new();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    assert!(matches!(
        session.stage_next(
            source.source(),
            StageIdentity {
                expected_generation: session.source_generation(),
                entry_id: "next".to_string(),
                queue_revision: 0,
                source_revision: 0,
            },
        ),
        Err(PlaybackError::Cancelled)
    ));
    session.stop().unwrap();
}

fn crossfade_supports_consecutive_promotions_and_rejects_stale_revisions_with(
    curve: CrossfadeCurve,
) {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};
    let source = TempWave::constant(480_000, 4_000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(
            CrossfadeConfig::new(5_000, 30_000)
                .unwrap()
                .with_curve(curve),
        ))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    for (generation, entry_id) in [(1, "second"), (2, "third")] {
        let identity = StageIdentity {
            expected_generation: generation,
            entry_id: entry_id.into(),
            queue_revision: generation,
            source_revision: 1,
        };
        session
            .stage_next(source.source(), identity.clone())
            .unwrap();
        let deadline = Instant::now() + TEST_TIMEOUT;
        while session
            .staged_source()
            .is_none_or(|s| s.state != StageState::Ready)
        {
            assert!(Instant::now() < deadline, "staging deadline");
            thread::sleep(Duration::from_millis(1));
        }
        let mut stale = identity.clone();
        stale.source_revision = 0;
        assert!(session.stage_next(source.source(), stale).is_err());
        assert_eq!(session.staged_source().unwrap().identity, identity);
        let prepared = lock(&session.stage).as_ref().cloned().unwrap();
        if generation == 1 {
            gate.release(250);
            advance_buffered_fade(&gate, &prepared, 251, 500);
            assert_eq!(session.source_generation(), 2);
        } else {
            gate.release(1);
            advance_buffered_fade(&gate, &prepared, 501, 750);
        }
    }
    gate.release(2_000);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 3);
    assert_eq!(
        session.active_stage().map(|stage| stage.entry_id),
        Some("third".to_string()),
        "the latest promotion replaces the previous active entry",
    );
    let frames = gate.snapshot();
    assert_eq!(frames.accepted.len(), 1_000);
    assert!(frames.accepted.windows(2).all(|w| w[0].0 + 960 == w[1].0));
    let events = session.take_crossfade_events();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, CrossfadeEvent::TransitionCompleted { .. }))
            .count(),
        2
    );
    session.stop().unwrap();
}

#[test]
fn crossfade_supports_consecutive_promotions_and_rejects_stale_revisions() {
    crossfade_supports_consecutive_promotions_and_rejects_stale_revisions_with(
        CrossfadeCurve::EqualPower,
    );
}

#[test]
fn crossfade_supports_consecutive_promotions_and_rejects_stale_revisions_with_the_adaptive_curve() {
    crossfade_supports_consecutive_promotions_and_rejects_stale_revisions_with(
        CrossfadeCurve::Adaptive,
    );
}

#[test]
fn cancelled_stage_cannot_be_replaced_by_an_older_revision() {
    use super::super::{CrossfadeConfig, StageIdentity};
    let source = TempWave::constant(480_000, 4_000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(5_000, 30_000).unwrap()))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    let mut identity = StageIdentity {
        expected_generation: 1,
        entry_id: "next".into(),
        queue_revision: 2,
        source_revision: 1,
    };
    session
        .stage_next(source.source(), identity.clone())
        .unwrap();
    session.clear_staged_source();
    identity.queue_revision = 1;
    assert!(session.stage_next(source.source(), identity).is_err());
    assert!(session.staged_source().is_none());
    session.stop().unwrap();
}

#[test]
fn unavailable_preparation_never_stalls_or_promotes() {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity};
    for mode in ["ignored", "failed", "expired", "cancelled"] {
        let source = TempWave::constant(480_000, 4_000);
        let session = PlaybackSession::new();
        session
            .configure_crossfade(Some(CrossfadeConfig::new(5_000, 30_000).unwrap()))
            .unwrap();
        let (output, gate) = GateOutput::new();
        session.play(source.source(), output).unwrap();
        assert!(gate.wait_for_calls(1));
        let identity = StageIdentity {
            expected_generation: 1,
            entry_id: mode.into(),
            queue_revision: 1,
            source_revision: 0,
        };
        match mode {
            "failed" => {
                session
                    .stage_next(
                        InputSource::file("/nonexistent-remedia-crossfade.wav"),
                        identity,
                    )
                    .unwrap();
            }
            "expired" => {
                session
                    .stage_next_with_expiration(source.source(), identity, Some(1))
                    .unwrap();
            }
            "cancelled" => {
                session.stage_next(source.source(), identity).unwrap();
                session.clear_staged_source();
            }
            _ => {}
        }
        gate.release(usize::MAX);
        assert_eq!(session.wait(), PlaybackState::Completed, "{mode}");
        assert_eq!(session.source_generation(), 1, "{mode}");
        assert_eq!(gate.snapshot().accepted.len(), 500, "{mode}");
        assert!(
            !session
                .take_crossfade_events()
                .iter()
                .any(|event| matches!(event, CrossfadeEvent::TransitionStarted { .. })),
            "{mode}"
        );
        assert!(session.staged_source().is_none());
        session.stop().unwrap();
    }
}

fn crossfade_pause_processing_seek_and_stop_preserve_control_semantics_with(curve: CrossfadeCurve) {
    use super::super::{CrossfadeConfig, StageIdentity};
    let source = TempWave::constant(480_000, 4_000);
    let session = Arc::new(PlaybackSession::new());
    session
        .configure_crossfade(Some(
            CrossfadeConfig::new(5_000, 30_000)
                .unwrap()
                .with_curve(curve),
        ))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    pause_at_first_blocked_frame(&session, &gate);
    session
        .stage_next(
            source.source(),
            StageIdentity {
                expected_generation: 1,
                entry_id: "next".into(),
                queue_revision: 1,
                source_revision: 0,
            },
        )
        .unwrap();
    session.set_filter_graph(Some("anull")).unwrap();
    session.set_volume(0.5).unwrap();
    assert_eq!(session.state(), PlaybackState::Paused);
    assert!(session.staged_source().is_some());
    session.seek(Duration::from_secs(2)).unwrap();
    assert!(session.staged_source().is_none());
    assert_eq!(session.source_generation(), 2);
    assert!(
        session
            .stage_next(
                source.source(),
                StageIdentity {
                    expected_generation: 1,
                    entry_id: "stale".into(),
                    queue_revision: 2,
                    source_revision: 0
                }
            )
            .is_err()
    );
    assert_eq!(session.state(), PlaybackState::Paused);
    assert_eq!(session.volume(), 0.5);
    session.resume().unwrap();
    assert!(gate.wait_for_calls(2));
    session.stop().unwrap();
    assert_eq!(session.state(), PlaybackState::Stopped);
}

#[test]
fn crossfade_pause_processing_seek_and_stop_preserve_control_semantics() {
    crossfade_pause_processing_seek_and_stop_preserve_control_semantics_with(
        CrossfadeCurve::EqualPower,
    );
}

#[test]
fn crossfade_pause_processing_seek_and_stop_preserve_control_semantics_with_the_adaptive_curve() {
    crossfade_pause_processing_seek_and_stop_preserve_control_semantics_with(
        CrossfadeCurve::Adaptive,
    );
}

#[test]
fn preparation_clock_uses_fade_plus_lead_and_late_staging_does_not_delay_eof() {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity};
    let source = TempWave::constant(1_920_000, 4_000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(5_000, 30_000).unwrap()))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    assert!(session.take_crossfade_events().is_empty());
    gate.release(250);
    assert!(gate.wait_for_calls(251));
    assert!(session.take_crossfade_events().iter().any(|event| matches!(
        event,
        CrossfadeEvent::PrepareRequested {
            generation: 1,
            remaining_ms: 35_000
        }
    )));
    gate.release(1_501);
    assert!(gate.wait_for_calls(1_752));
    session
        .stage_next(
            source.source(),
            StageIdentity {
                expected_generation: 1,
                entry_id: "too-late".into(),
                queue_revision: 1,
                source_revision: 0,
            },
        )
        .unwrap();
    gate.release(usize::MAX);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 1);
    assert_eq!(gate.snapshot().accepted.len(), 2_000);
    session.stop().unwrap();
}

/// Model an output clock without assuming that an unpaced release-build mixer
/// yields to the independently scheduled decoder. Keep the last fade frame
/// blocked so callers can stage the next occurrence before its own deadline.
fn advance_buffered_fade(
    gate: &GateHandle,
    stage: &Arc<super::super::PreparedStage>,
    first_call: usize,
    last_call: usize,
) {
    assert!(gate.wait_for_calls(first_call));
    for call in first_call..last_call {
        let deadline = Instant::now() + TEST_TIMEOUT;
        while stage.buffer.buffered_samples() < 960 {
            assert!(
                Instant::now() < deadline,
                "decoder did not refill during fade at frame {call}"
            );
            assert!(stage.snapshot().error.is_none(), "staged decoder failed");
            thread::yield_now();
        }
        gate.release(1);
        assert!(gate.wait_for_calls(call + 1));
    }
}

fn interrupted_fade_continues_outgoing_without_waiting_for_incoming_pcm_with(
    curve: CrossfadeCurve,
) {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};
    let source = TempWave::constant(480_000, 4_000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(
            CrossfadeConfig::new(5_000, 30_000)
                .unwrap()
                .with_curve(curve),
        ))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(source.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    session
        .stage_next(
            source.source(),
            StageIdentity {
                expected_generation: 1,
                entry_id: "interrupted".into(),
                queue_revision: 1,
                source_revision: 0,
            },
        )
        .unwrap();
    let stage = lock(&session.stage).as_ref().cloned().unwrap();
    let deadline = Instant::now() + TEST_TIMEOUT;
    while stage.snapshot().state != StageState::Ready {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    gate.release(250);
    assert!(gate.wait_for_calls(251));
    assert_eq!(session.source_generation(), 2);
    // Simulate the provider losing its PCM while the first mixed frame is in
    // the output. The next read must cancel overlap rather than wait on it.
    stage.buffer.cancel();
    gate.release(1_000);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 1);
    let frames = gate.snapshot();
    assert_eq!(frames.accepted.len(), 500);
    assert!(frames.finished);
    assert!(frames.accepted.windows(2).all(|w| w[0].0 + 960 == w[1].0));
    let events = session.take_crossfade_events();
    assert!(events.iter().any(|event| matches!(
        event,
        CrossfadeEvent::TransitionCancelled {
            outgoing_generation: 1,
            incoming_generation: 2,
            ..
        }
    )));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, CrossfadeEvent::TransitionCompleted { .. }))
    );
    session.stop().unwrap();
}

#[test]
fn interrupted_fade_continues_outgoing_without_waiting_for_incoming_pcm() {
    interrupted_fade_continues_outgoing_without_waiting_for_incoming_pcm_with(
        CrossfadeCurve::EqualPower,
    );
}

#[test]
fn interrupted_fade_continues_outgoing_without_waiting_for_incoming_pcm_with_the_adaptive_curve() {
    interrupted_fade_continues_outgoing_without_waiting_for_incoming_pcm_with(
        CrossfadeCurve::Adaptive,
    );
}

#[test]
fn crossfade_without_a_ready_stage_preserves_all_source_opus_packets() {
    use super::super::CrossfadeConfig;
    let fixture = include_bytes!("../../../tests/fixtures/generated-opus-passthrough.ogg");
    let (sink, handle) = StepPacketSink::new();
    handle.release(1000);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1000, 5000).unwrap()))
        .unwrap();
    session
        .play(
            InputSource::bytes(fixture.to_vec()),
            OpusEncoderOutput::new(sink).unwrap(),
        )
        .unwrap();
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(
        session.processing_mode(),
        Some(PlaybackProcessingMode::Passthrough)
    );
    let actual = handle.snapshot().packets;
    let (sink, handle) = StepPacketSink::new();
    handle.release(1000);
    let reference = PlaybackSession::new();
    reference
        .play(
            InputSource::bytes(fixture.to_vec()),
            OpusEncoderOutput::new(sink).unwrap(),
        )
        .unwrap();
    assert_eq!(reference.wait(), PlaybackState::Completed);
    assert_eq!(actual, handle.snapshot().packets);
}

#[test]
fn opus_crossfade_enters_pcm_at_overlap_and_keeps_exact_output_sample_accounting() {
    use super::super::{CrossfadeConfig, StageIdentity};
    let fixture = include_bytes!("../../../tests/fixtures/generated-opus-passthrough.ogg");
    let (sink, handle) = StepPacketSink::new();
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1000, 5000).unwrap()))
        .unwrap();
    session
        .play(
            InputSource::bytes(fixture.to_vec()),
            OpusEncoderOutput::new(sink).unwrap(),
        )
        .unwrap();
    assert!(handle.wait_for_calls(1));
    assert_eq!(
        session.processing_mode(),
        Some(PlaybackProcessingMode::Passthrough)
    );
    session
        .stage_next(
            InputSource::bytes(fixture.to_vec()),
            StageIdentity {
                expected_generation: session.source_generation(),
                entry_id: "next".into(),
                queue_revision: 1,
                source_revision: 1,
            },
        )
        .unwrap();
    let deadline = Instant::now() + TEST_TIMEOUT;
    while session.staged_source().unwrap().buffered_samples < 96000 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    handle.release(1000);
    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 2);
    // The short staged source may already be fully decoded when the overlap ends, so whether it
    // returns to packets for its last moments is timing dependent. Accounting is not.
    let packets = handle.snapshot().packets;
    assert!(packets.windows(2).all(|pair| pair[1].start_sample
        == pair[0].start_sample + u64::from(pair[0].media_samples_per_channel)));
    assert_eq!(
        packets
            .iter()
            .map(|packet| u64::from(packet.media_samples_per_channel))
            .sum::<u64>(),
        145920
    );
}

#[test]
fn crossfade_policy_restores_direct_opus_after_temporary_volume_processing() {
    use super::super::CrossfadeConfig;
    let fixture = include_bytes!("../../../tests/fixtures/generated-opus-passthrough.ogg");
    let (sink, handle) = StepPacketSink::new();
    let session = Arc::new(PlaybackSession::new());
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1000, 5000).unwrap()))
        .unwrap();
    session
        .play(
            InputSource::bytes(fixture.to_vec()),
            OpusEncoderOutput::new(sink).unwrap(),
        )
        .unwrap();
    assert!(handle.wait_for_calls(1));
    let update_session = Arc::clone(&session);
    let update = thread::spawn(move || update_session.set_volume(0.5));
    let deadline = Instant::now() + TEST_TIMEOUT;
    while session.volume() != 0.5 {
        assert!(Instant::now() < deadline);
        thread::yield_now();
    }
    handle.release(1);
    assert!(handle.wait_for_calls(2));
    update.join().unwrap().unwrap();
    assert_eq!(
        session.processing_mode(),
        Some(PlaybackProcessingMode::Transcoding)
    );
    session.set_volume(1.0).unwrap();
    handle.release(1);
    assert!(handle.wait_for_calls(3));
    assert_eq!(
        session.processing_mode(),
        Some(PlaybackProcessingMode::Passthrough)
    );
    handle.release(1000);
    assert_eq!(session.wait(), PlaybackState::Completed);
    let packets = handle.snapshot().packets;
    assert_eq!(
        packets
            .iter()
            .map(|packet| u64::from(packet.media_samples_per_channel))
            .sum::<u64>(),
        96960
    );
}

#[test]
fn cancelling_http_preparation_preserves_unrelated_playback_and_joins_every_worker() {
    use super::super::{CrossfadeConfig, StageIdentity};
    use std::io::Read;
    use std::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let (seen, request_seen) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut connection, _) = listener.accept().unwrap();
        connection.set_read_timeout(Some(TEST_TIMEOUT)).unwrap();
        let mut request = [0; 4096];
        assert!(connection.read(&mut request).unwrap() > 0);
        seen.send(()).unwrap();
        // Never send headers. FFmpeg must close this connection on cancellation.
        let _ = connection.read(&mut request);
    });
    let fixture = TempWave::constant(480000, 4096);
    let session = PlaybackSession::new();
    session
        .configure_crossfade(Some(CrossfadeConfig::new(1000, 5000).unwrap()))
        .unwrap();
    let (output, gate) = GateOutput::new();
    session.play(fixture.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    session
        .stage_next(
            InputSource::http_url(format!("http://{address}/stalled")),
            StageIdentity {
                expected_generation: session.source_generation(),
                entry_id: "stalled".into(),
                queue_revision: 1,
                source_revision: 1,
            },
        )
        .unwrap();
    request_seen.recv_timeout(TEST_TIMEOUT).unwrap();
    let unrelated = PlaybackSession::new();
    unrelated.play(fixture.source(), NullOutput::new()).unwrap();
    assert_eq!(unrelated.wait(), PlaybackState::Completed);
    let started = Instant::now();
    session.stop().unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(session.staged_source().is_none());
    assert!(lock(&session.worker).is_none());
    assert!(gate.snapshot().cancelled);
    server.join().unwrap();
}

/// Wait until the staged source has fully buffered and reports ready.
fn wait_for_ready_stage(session: &PlaybackSession) -> Arc<super::super::PreparedStage> {
    use super::super::StageState;

    let stage = lock(&session.stage).as_ref().cloned().unwrap();
    let deadline = Instant::now() + TEST_TIMEOUT;

    while stage.snapshot().state != StageState::Ready {
        assert!(Instant::now() < deadline, "stage did not become ready");
        thread::yield_now();
    }

    stage
}

fn adaptive_session(
    outgoing: &TempWave,
    entry: &str,
) -> (
    Arc<PlaybackSession>,
    GateHandle,
    Arc<super::super::PreparedStage>,
) {
    use super::super::{CrossfadeConfig, StageIdentity};

    let session = Arc::new(PlaybackSession::new());

    session
        .configure_crossfade(Some(
            CrossfadeConfig::new(5_000, 30_000)
                .unwrap()
                .with_curve(CrossfadeCurve::Adaptive),
        ))
        .unwrap();

    let (output, gate) = GateOutput::new();

    session.play(outgoing.source(), output).unwrap();
    assert!(gate.wait_for_calls(1));
    session
        .stage_next(
            outgoing.source(),
            StageIdentity {
                expected_generation: 1,
                entry_id: entry.into(),
                queue_revision: 1,
                source_revision: 0,
            },
        )
        .unwrap();

    let stage = wait_for_ready_stage(&session);

    (session, gate, stage)
}

#[test]
fn adaptive_overlap_survives_pause_and_resume_with_continuous_output() {
    use super::super::CrossfadeEvent;

    let source = TempWave::constant(480_000, 8_000);
    let (session, gate, stage) = adaptive_session(&source, "paused-fade");

    gate.release(250);
    assert!(gate.wait_for_calls(251));
    assert_eq!(session.source_generation(), 2, "the overlap has begun");

    // Pause with a mixed frame in flight, then resume in the middle of the fade.
    let pausing = Arc::clone(&session);
    let pause_thread = thread::spawn(move || pausing.pause());

    assert!(wait_for_state(&session, PlaybackState::Pausing));
    gate.release(1);
    assert!(pause_thread.join().unwrap().is_ok());
    assert_eq!(session.state(), PlaybackState::Paused);
    assert_eq!(session.staged_source().map(|stage| stage.state), None);

    session.resume().unwrap();
    advance_buffered_fade(&gate, &stage, 252, 500);
    gate.release(1_000);

    assert_eq!(session.wait(), PlaybackState::Completed);
    assert_eq!(session.source_generation(), 2);

    let frames = gate.snapshot();

    assert!(frames.finished);
    assert!(frames.accepted.windows(2).all(|w| w[0].0 + 960 == w[1].0));
    assert!(frames.accepted.iter().all(|(_, sample)| sample.is_finite()));
    assert!(
        session
            .take_crossfade_events()
            .iter()
            .any(|event| matches!(event, CrossfadeEvent::TransitionCompleted { .. }))
    );
}

#[test]
fn seeking_during_an_adaptive_overlap_cancels_it_and_restores_outgoing_playback() {
    use super::super::CrossfadeEvent;

    let source = TempWave::constant(480_000, 8_000);
    let (session, gate, _stage) = adaptive_session(&source, "seeked-fade");

    gate.release(250);
    assert!(gate.wait_for_calls(251));
    assert_eq!(session.source_generation(), 2);

    let seeking = Arc::clone(&session);
    let seek_thread = thread::spawn(move || seeking.seek(Duration::from_secs(1)));

    // The request must be queued before the blocked frame is released, or the
    // worker would wait on the gate for a frame the seek has not yet replaced.
    assert!(wait_for_pending_seek(&session));
    gate.release(1);
    assert!(seek_thread.join().unwrap().is_ok());
    assert!(session.staged_source().is_none());
    assert_eq!(
        session.source_generation(),
        3,
        "a seek starts a new timeline"
    );
    assert_eq!(
        session.active_stage(),
        None,
        "cancelling the fade restores the entry that was active before it began",
    );

    gate.release(1_000);
    assert_eq!(session.wait(), PlaybackState::Completed);

    let events = session.take_crossfade_events();

    assert!(events.iter().any(|event| matches!(
        event,
        CrossfadeEvent::TransitionCancelled {
            outgoing_generation: 1,
            incoming_generation: 2,
            ..
        }
    )));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, CrossfadeEvent::TransitionCompleted { .. }))
    );
    assert!(gate.snapshot().finished);
}

#[test]
fn adaptive_overlap_of_opposed_sources_never_boosts_the_cancellation() {
    // Opposite-sign constants cancel at the midpoint under equal-power; the
    // adaptive curve must not amplify that dip back up.
    let outgoing = TempWave::constant(480_000, 8_000);
    let incoming = TempWave::constant(480_000, -8_000);
    let (session, gate, stage) = {
        use super::super::{CrossfadeConfig, StageIdentity};

        let session = Arc::new(PlaybackSession::new());

        session
            .configure_crossfade(Some(
                CrossfadeConfig::new(5_000, 30_000)
                    .unwrap()
                    .with_curve(CrossfadeCurve::Adaptive),
            ))
            .unwrap();

        let (output, gate) = GateOutput::new();

        session.play(outgoing.source(), output).unwrap();
        assert!(gate.wait_for_calls(1));
        session
            .stage_next(
                incoming.source(),
                StageIdentity {
                    expected_generation: 1,
                    entry_id: "opposed".into(),
                    queue_revision: 1,
                    source_revision: 0,
                },
            )
            .unwrap();

        let stage = wait_for_ready_stage(&session);

        (session, gate, stage)
    };

    gate.release(250);
    advance_buffered_fade(&gate, &stage, 251, 500);
    gate.release(1_000);

    assert_eq!(session.wait(), PlaybackState::Completed);

    let ceiling = 8_000.0 / 32_768.0 + 1.0e-4;
    let frames = gate.snapshot();

    assert!(
        frames
            .accepted
            .iter()
            .all(|(_, sample)| sample.abs() <= ceiling),
        "adaptive output must stay within the loudest source"
    );
}

#[test]
fn smart_crossfade_removes_confirmed_tail_and_preserves_trimmed_source_progress() {
    use super::super::{CrossfadeConfig, CrossfadeEvent, StageIdentity, StageState};

    for curve in [CrossfadeCurve::EqualPower, CrossfadeCurve::Adaptive] {
        let mut samples = vec![8_000; 6 * 48_000];
        samples.extend(vec![0; 4 * 48_000]);
        let outgoing = TempWave::from_samples(samples);
        let mut samples = vec![0; 48_000];
        samples.extend(vec![-8_000; 9 * 48_000]);
        let incoming = TempWave::from_samples(samples);
        let session = PlaybackSession::new();
        session
            .configure_crossfade(Some(
                CrossfadeConfig::new(1_000, 5_000)
                    .unwrap()
                    .with_curve(curve),
            ))
            .unwrap();
        let (output, gate) = GateOutput::new();
        session.play(outgoing.source(), output).unwrap();
        assert!(gate.wait_for_calls(1));
        session
            .stage_next(
                incoming.source(),
                StageIdentity {
                    expected_generation: session.source_generation(),
                    entry_id: "smart".into(),
                    queue_revision: 1,
                    source_revision: 0,
                },
            )
            .unwrap();
        let deadline = Instant::now() + TEST_TIMEOUT;
        while session.staged_source().unwrap().state != StageState::Ready
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(2));
        }
        let prepared = lock(&session.stage).as_ref().cloned().unwrap();
        assert!((44_000..=46_000).contains(&prepared.trimmed_samples.load(Ordering::Acquire)));
        let mut started_at = None;
        for call in 1..450 {
            gate.release(1);
            assert!(gate.wait_for_calls(call + 1));
            if session
                .take_crossfade_events()
                .iter()
                .any(|event| matches!(event, CrossfadeEvent::TransitionStarted { .. }))
            {
                started_at = Some(call);
                break;
            }
            // Let the independent probe and bounded producer make progress.
            thread::sleep(Duration::from_millis(1));
        }
        let start = started_at.expect("smart transition started");
        assert!((260..=290).contains(&start), "start frame {start}");
        advance_buffered_fade(&gate, &prepared, start + 1, start + 60);
        gate.release(1_000);
        assert_eq!(session.wait(), PlaybackState::Completed);
        assert_eq!(session.source_generation(), 2);
        assert_eq!(session.duration(), Some(Duration::from_secs(10)));
        let media = session
            .position()
            .media
            .expect("incoming media progress")
            .position;
        assert!((Duration::from_millis(9_980)..=Duration::from_millis(10_020)).contains(&media));
        let result = gate.snapshot();
        let total: u64 = result.accepted.len() as u64 * 960;
        assert!(
            (680_000..730_000).contains(&total),
            "output samples {total}"
        );
        assert!(
            result
                .accepted
                .windows(2)
                .all(|pair| (1..=960).contains(&(pair[1].0 - pair[0].0)))
        );
    }
}
