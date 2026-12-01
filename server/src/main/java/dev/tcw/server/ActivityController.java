package dev.tcw.server;

import java.util.List;
import java.util.UUID;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
class ActivityController {
    private final ActivityFeed feed;
    ActivityController(ActivityFeed feed) { this.feed = feed; }

    record ReadThrough(@NotNull @Min(0) Long through) {}

    @GetMapping("/activity-feed")
    List<ActivityFeed.ProjectActivity> snapshot(@RequestAttribute(AccessConfig.PRINCIPAL) AuthService.Principal who) {
        return feed.snapshot(who.user().id());
    }

    @PostMapping("/projects/{id}/activities/read")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void read(@PathVariable UUID id, @RequestAttribute(AccessConfig.PRINCIPAL) AuthService.Principal who,
              @Valid @RequestBody ReadThrough input) {
        feed.markRead(id.toString(), who.user().id(), input.through());
    }
}
