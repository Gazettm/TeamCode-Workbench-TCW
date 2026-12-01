package dev.tcw.server;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class TcwApplication {
    public static void main(String[] args) {
        SpringApplication.run(TcwApplication.class, args);
    }
}
