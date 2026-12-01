-- Written by `npm run formal:export` from src/shared/jobStatus.ts. Do not edit by hand.
namespace JobStatus

inductive Status where
  | queued
  | running
  | completed
  | failed
  deriving DecidableEq, Repr

def all : List Status := [.queued, .running, .completed, .failed]
def final : List Status := [.completed, .failed]
def initial : List Status := [.queued, .completed]
def moves : List (Status × Status) :=
  [(.queued, .running), (.queued, .failed), (.running, .completed), (.running, .failed), (.running, .queued)]

end JobStatus
